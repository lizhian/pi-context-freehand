import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { StringEnum, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import type {
  ContextEditableContent,
  ContextEditEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const toolName = "context_freehand";
const summaryLimit = 20_000;
const pageSize = 2_000;
const inspectPageSize = 30;
// shortcut: images count as a flat 4,800 characters (~1,200 tokens); measure real image tokens if this misjudges the meter.
const imageSize = 4_800;
const autoCompactFlag = "freehand-auto-compact";
const summaryMark = "[context_freehand summary of ";
const handoffAppliedMark = "handoff applied; supersedes [context_freehand] lines with a lower turn number";
const handoffNotApplied = " | handoff not applied: context changed this turn; call handoff again if still needed";
const handoffNote = `[context_freehand]${handoffNotApplied}`;
const fmt = (value: number) => value.toLocaleString("en-US");

type Action =
  | { action: "shorten"; id: string; summary: string }
  | { action: "drop"; id: string }
  | { action: "handoff"; summary: string; keepFromId: string | null };
type EditableMessage = Extract<AgentMessage, { role: "user" | "assistant" | "toolResult" | "custom" }>;
type Editable = { id: string; message: EditableMessage };

function isEditable(message: AgentMessage | undefined): message is EditableMessage {
  return ["user", "assistant", "toolResult", "custom"].includes(message?.role ?? "");
}

function isAction(value: unknown): value is Action {
  if (!value || typeof value !== "object" || !("action" in value)) return false;
  const v = value as Record<string, unknown>;
  if (v.action === "handoff") {
    return typeof v.summary === "string" && (v.keepFromId === null || typeof v.keepFromId === "string");
  }
  if (v.action === "drop") return typeof v.id === "string";
  if (v.action === "shorten") return typeof v.id === "string" && typeof v.summary === "string";
  return false;
}

function sourceContent(entry: SessionEntry | undefined): ContextEditableContent | undefined {
  if (entry?.type === "custom_message") return entry.content;
  if (entry?.type === "message" && isEditable(entry.message)) return entry.message.content;
}

function isSignedThinking(block: Exclude<ContextEditableContent, string>[number]): boolean {
  return block.type === "thinking" && (block.redacted === true || Boolean(block.thinkingSignature?.trim()));
}

function render(content: ContextEditableContent): string {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "thinking") return block.thinking;
    if (block.type === "toolCall") return `[tool call ${block.name} ${JSON.stringify(block.arguments)}]`;
    return `[${block.type}]`;
  }).filter(Boolean).join("\n");
}

function size(content: ContextEditableContent, replaceableOnly = false): number {
  if (typeof content === "string") return content.length;
  let total = 0;
  for (const block of content) {
    if (block.type === "text") total += block.text.length;
    else if (block.type === "image") total += imageSize;
    else if (block.type === "thinking") total += replaceableOnly && isSignedThinking(block) ? 0 : block.thinking.length;
    else if (block.type === "toolCall" && !replaceableOnly) total += block.name.length + JSON.stringify(block.arguments).length;
  }
  return total;
}

function replacementText(id: string, summary: string) {
  return `${summaryMark}${id}; use recall for the original]\n${summary}`;
}

// Keep tool calls (for pairing), signed/redacted thinking, and textSignature in their original order.
function shortened(message: EditableMessage, id: string, summary: string): ContextEditableContent {
  const text = replacementText(id, summary);
  if (message.role !== "assistant") return text;
  let placed = false;
  const blocks: Extract<EditableMessage, { role: "assistant" }>["content"] = [];
  for (const block of message.content) {
    if (block.type === "thinking") {
      if (isSignedThinking(block)) blocks.push(block);
    } else if (block.type === "text") {
      if (!placed) {
        blocks.push(block.textSignature ? { type: "text", text, textSignature: block.textSignature } : { type: "text", text });
        placed = true;
      } else if (block.textSignature) {
        blocks.push({ type: "text", text: "", textSignature: block.textSignature });
      }
    } else if (block.type === "toolCall") {
      if (!placed) {
        blocks.push({ type: "text", text });
        placed = true;
      }
      blocks.push(block);
    }
  }
  if (!placed) blocks.push({ type: "text", text });
  return blocks;
}

function isSkippedAssistant(message: AgentMessage | undefined): boolean {
  return message?.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted");
}

function editable(entries: ProjectedSessionEntry[]): Editable[] {
  return entries.flatMap(({ sourceEntry, messages }) =>
    sourceContent(sourceEntry) !== undefined && isEditable(messages[0]) && !isSkippedAssistant(messages[0])
      ? [{ id: sourceEntry.id, message: messages[0] }]
      : []
  );
}

// What the provider actually receives.
function isSent(m: AgentMessage): boolean {
  return m.role !== "system" && !isSkippedAssistant(m) && !(m.role === "bashExecution" && m.excludeFromContext);
}

function readOnlySummary(projected: ProjectedSessionEntry[]): string | undefined {
  const parts: string[] = [];
  for (const { messages } of projected) {
    for (const m of messages) {
      if (m.role === "compactionSummary") parts.push(`compactionSummary (${m.summary.length} chars)`);
      else if (m.role === "branchSummary") parts.push(`branchSummary (${m.summary.length} chars)`);
      else if (m.role === "bashExecution" && !m.excludeFromContext) {
        parts.push(`bashExecution (${m.command.length + m.output.length} chars)`);
      }
    }
  }
  if (parts.length) return `Read-only in context (archive via handoff): ${parts.join(", ")}`;
}

// Results directly follow their assistant; match by position because some providers reuse call ids across turns.
function toolGroup(entries: Editable[], owner: Editable): Editable[] {
  if (owner.message.role !== "assistant") return [];
  const calls = new Set(owner.message.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []));
  const group = [owner];
  for (const entry of entries.slice(entries.indexOf(owner) + 1)) {
    // delete: each call takes one result, so a later orphan with a reused id is not pulled in.
    if (entry.message.role !== "toolResult" || !calls.delete(entry.message.toolCallId)) break;
    group.push(entry);
  }
  return group;
}

function isUserLike(role: AgentMessage["role"]): boolean {
  return role !== "assistant" && role !== "system";
}

// Bedrock and strict providers reject conversations that start with assistant or newly join two same-side turns.
function breaksAlternation(projected: ProjectedSessionEntry[], groupIds: Set<string>, allDropped: Set<string>): boolean {
  const active = projected
    .map((entry) => ({ id: entry.sourceEntry.id, messages: entry.messages.filter(isSent) }))
    .filter((entry) => entry.messages.length > 0);
  const kept = active.filter((entry) => !allDropped.has(entry.id));
  if (kept[0]?.messages[0]?.role === "assistant") return true;
  // Only a removed span holding the other side can create a new same-side pair; existing pairs are Pi-native.
  const groupSides = new Set(active.filter((entry) => groupIds.has(entry.id)).flatMap((entry) => entry.messages.map((m) => isUserLike(m.role))));
  for (let i = 0; i < active.length; i++) {
    if (!groupIds.has(active[i].id)) continue;
    const prev = active.slice(0, i).findLast((entry) => !allDropped.has(entry.id))?.messages.at(-1);
    const next = active.slice(i + 1).find((entry) => !allDropped.has(entry.id))?.messages[0];
    if (prev && next && isUserLike(prev.role) === isUserLike(next.role) && groupSides.has(!isUserLike(prev.role))) return true;
  }
  return false;
}

// The smallest unit that can leave without unpaired tool calls: a user message with its whole exchange (up to the
// next user message), an assistant turn with its tool results, or one custom message. Alternation is checked last.
function dropGroup(
  all: Editable[],
  busy: Set<string>,
  projected: ProjectedSessionEntry[],
  id: string,
  alreadyDropped: Set<string> = new Set(),
): Editable[] | undefined {
  const target = all.find((entry) => entry.id === id && !busy.has(entry.id));
  if (!target) return;
  const at = all.indexOf(target);
  let group: Editable[];
  if (target.message.role === "user") {
    // The exchange runs to the next user message or read-only message (bash output, a summary), whichever comes first.
    const from = projected.findIndex((entry) => entry.sourceEntry.id === target.id);
    const editableIds = new Set(all.map((entry) => entry.id));
    const stop = projected.findIndex((entry, i) => i > from && entry.messages.some(isSent)
      && (!editableIds.has(entry.sourceEntry.id) || entry.messages[0]?.role === "user"));
    const span = new Set(projected.slice(from, stop < 0 ? undefined : stop).map((entry) => entry.sourceEntry.id));
    group = all.filter((entry) => span.has(entry.id));
  } else if (target.message.role === "custom") {
    group = [target];
  } else {
    const owner = target.message.role === "toolResult"
      ? all.slice(0, at).findLast(({ message }) => message.role === "assistant")
      : target;
    group = owner ? toolGroup(all, owner) : [];
  }
  if (!group.includes(target) || group.some((entry) => busy.has(entry.id))) return;
  const groupIds = new Set(group.map((entry) => entry.id));
  const nextDropped = new Set([...alreadyDropped, ...groupIds]);
  if (breaksAlternation(projected, groupIds, nextDropped)) return;
  return group;
}

function validKeepFrom(projected: ProjectedSessionEntry[], entries: Editable[], id: string): boolean {
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0 || entries[index].message.role === "toolResult") return false;
  if (index > 0) return true;
  // The first editable entry is a cut only when a read-only summary or bash message precedes it.
  const at = projected.findIndex((entry) => entry.sourceEntry.id === id);
  return projected.slice(0, at).some((entry) => entry.messages.some(isSent));
}

function entryUsage(entry: SessionEntry) {
  if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
    return entry.message.usage;
  }
  if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") return entry.usage;
}

function archivedEntries(branch: SessionEntry[], visible: Set<string>, busy: Set<string> = new Set()) {
  return branch.flatMap((entry): { id: string; label: string; content: ContextEditableContent }[] => {
    if (visible.has(entry.id) || busy.has(entry.id)) return [];
    if (entry.type === "custom_message") return [{ id: entry.id, label: "custom", content: entry.content }];
    if (entry.type !== "message" || !isEditable(entry.message) || isSkippedAssistant(entry.message)) return [];
    const label = entry.message.role === "toolResult" ? `tool ${entry.message.toolName}` : entry.message.role;
    return [{ id: entry.id, label, content: entry.message.content }];
  });
}

function usageTotals(ctx: ExtensionContext) {
  const total = { input: 0, cacheRead: 0, output: 0, cost: 0 };
  // Spend is session-wide like FreeHand's counters and Pi's footer: it does not shrink when /tree moves to another branch.
  for (const entry of ctx.sessionManager.getEntries()) {
    const u = entryUsage(entry);
    if (!u) continue;
    total.input += u.input + u.cacheRead + u.cacheWrite;
    total.cacheRead += u.cacheRead;
    total.output += u.output;
    total.cost += u.cost.total;
  }
  return total;
}

function meter(ctx: ExtensionContext, savedChars = 0, editCount = 0, handoff = false): string {
  const usage = ctx.getContextUsage();
  // Turns count along the branch so every line in context has a lower number than a newer one, even after /fork.
  const turns = ctx.sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "assistant").length;
  const total = usageTotals(ctx);
  let context = "unknown";
  if (handoff) {
    context = `unknown until the next response${usage ? ` / ${fmt(usage.contextWindow)} tokens` : ""}`;
  } else if (usage) {
    if (usage.tokens == null) {
      context = `unknown / ${fmt(usage.contextWindow)} tokens`;
    } else {
      const tokens = Math.max(0, usage.tokens - Math.round(savedChars / 4));
      const pct = Math.round((tokens / usage.contextWindow) * 100);
      context = `${savedChars !== 0 ? "~" : ""}${fmt(tokens)} / ${fmt(usage.contextWindow)} tokens (${pct}%)`;
    }
  }
  const applied = handoff
    ? ` | ${handoffAppliedMark}`
    : editCount > 0 ? ` | ${editCount} edit${editCount === 1 ? "" : "s"} applied` : "";
  const startedAt = Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "");
  const elapsed = Number.isFinite(startedAt) ? ` | ${Math.max(0, (Date.now() - startedAt) / 60_000).toFixed(1)} min elapsed` : "";
  return `[context_freehand] turn ${turns} | context ${context}${applied} | total in ${fmt(total.input)} (cached ${fmt(total.cacheRead)}) out ${fmt(total.output)}, $${total.cost.toFixed(4)}${elapsed}`;
}

function isShortenEdit(entry: Extract<SessionEntry, { type: "context_edit" }>): boolean {
  if (!entry.replacement) return false;
  const { content } = entry.replacement;
  const firstText = typeof content === "string"
    ? content
    : content.find((block): block is TextContent => block.type === "text")?.text;
  return firstText?.startsWith(`${summaryMark}${entry.targetId};`) ?? false;
}

// Only where turn_end appends the note: summaries the model or Pi wrote may quote it mid-text.
function hasSkippedHandoff(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return Boolean(entry.fromHook) && entry.summary.endsWith(handoffNote);
  if (entry.type === "custom_message") {
    if (typeof entry.content === "string") return entry.content.endsWith(handoffNote);
    const last = entry.content.at(-1);
    return last?.type === "text" && last.text === handoffNote;
  }
  if (entry.type === "context_edit" && entry.replacement && Array.isArray(entry.replacement.content)) {
    const last = entry.replacement.content.at(-1);
    return last?.type === "text" && last.text.startsWith("[context_freehand] turn ") && last.text.endsWith(handoffNotApplied);
  }
  return false;
}

function statusReport(ctx: ExtensionContext, autoCompactEnabled: boolean): string {
  const projected = ctx.sessionManager.buildSessionProjection().entries;
  const branch = ctx.sessionManager.getBranch();
  const active = editable(projected);
  const visible = new Set(active.map((entry) => entry.id));
  const archived = archivedEntries(branch, visible);
  const total = usageTotals(ctx);
  const cacheHit = total.input > 0 ? `${((total.cacheRead / total.input) * 100).toFixed(1)}%` : "n/a";

  const roles = { user: 0, assistant: 0, toolResult: 0, custom: 0 };
  let activeChars = 0;
  for (const { message } of active) {
    roles[message.role]++;
    activeChars += size(message.content);
  }
  for (const { messages } of projected) {
    for (const m of messages) {
      if (m.role === "compactionSummary" || m.role === "branchSummary") activeChars += m.summary.length;
      else if (m.role === "bashExecution" && !m.excludeFromContext) activeChars += m.command.length + m.output.length;
    }
  }

  let rawChars = 0;
  const calls = { inspect: 0, recall: 0, shorten: 0, drop: 0, handoff: 0 };
  let errors = 0;
  let shortens = 0;
  let nullEdits = 0;
  let partialHandoffs = 0;
  let fullHandoffs = 0;
  let piCompactions = 0;
  let handoffSkipped = 0;

  for (const entry of branch) {
    const raw = sourceContent(entry);
    if (raw !== undefined && !(entry.type === "message" && isSkippedAssistant(entry.message))) {
      rawChars += size(raw);
    } else if (entry.type === "message" && entry.message.role === "bashExecution" && !entry.message.excludeFromContext) {
      rawChars += entry.message.command.length + entry.message.output.length;
    }
    if (entry.type === "message" && entry.message.role === "assistant" && !isSkippedAssistant(entry.message)) {
      for (const block of entry.message.content) {
        if (block.type !== "toolCall" || block.name !== toolName) continue;
        const action = (block.arguments as Record<string, unknown> | undefined)?.action;
        if (typeof action === "string" && Object.hasOwn(calls, action)) calls[action as keyof typeof calls]++;
      }
    } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === toolName && entry.message.isError) {
      errors++;
    } else if (entry.type === "context_edit") {
      if (entry.replacement === null) nullEdits++;
      else if (isShortenEdit(entry)) shortens++;
    } else if (entry.type === "compaction") {
      // fromHook: Pi's own compaction may copy an earlier handoff summary (and its mark) into its merged summary.
      if (entry.fromHook && entry.summary.includes(handoffAppliedMark)) {
        if (entry.firstKeptEntryId === entry.id) fullHandoffs++;
        else partialHandoffs++;
      } else {
        piCompactions++;
      }
    }
    if (hasSkippedHandoff(entry)) handoffSkipped++;
  }

  // shortcut: assumes no other extension writes null context_edits; tag FreeHand drops if coexisting becomes supported.
  const dropped = Math.max(0, nullEdits - partialHandoffs * 2);
  const handoffs = partialHandoffs + fullHandoffs;
  const pct = rawChars > 0 ? `${((activeChars / rawChars) * 100).toFixed(1)}%` : "0%";
  const readOnly = readOnlySummary(projected);
  const largest = active
    .map(({ id, message }, i) => ({
      index: i + 1,
      id,
      label: message.role === "toolResult" ? `tool ${message.toolName}` : message.role,
      chars: size(message.content),
    }))
    .sort((a, b) => b.chars - a.chars)
    .slice(0, 3)
    .map((e) => `#${e.index} ${e.id} ${e.label} ${fmt(e.chars)} chars`)
    .join(", ");

  return [
    meter(ctx),
    `Auto-compact: ${autoCompactEnabled ? `on (--${autoCompactFlag})` : "off (FreeHand manages)"} | cache hit ${cacheHit}`,
    `Active: ${active.length} ${active.length === 1 ? "entry" : "entries"} (${roles.user} user, ${roles.assistant} assistant, ${roles.toolResult} tool, ${roles.custom} custom) | archived ${archived.length}`,
    ...(readOnly ? [readOnly] : []),
    `Size: active ${fmt(activeChars)} of ${fmt(rawChars)} raw chars on this branch (${pct}, includes /compact)`,
    ...(largest ? [`Largest: ${largest}`] : []),
    `Calls: inspect ${calls.inspect}, recall ${calls.recall}, shorten ${calls.shorten}, drop ${calls.drop}, handoff ${calls.handoff} | errors ${errors}`,
    `Applied: shorten ${shortens}, drop ${dropped} ${dropped === 1 ? "entry" : "entries"}, handoff ${handoffs} (${partialHandoffs} partial, ${fullHandoffs} full) | handoff skipped ${handoffSkipped} | Pi compactions ${piCompactions}`,
  ].join("\n");
}

function notify(ctx: ExtensionContext, text: string, type: "info" | "warning" | "error") {
  // Print mode (-p) binds a no-op UI context; console.log reaches the terminal (stderr under Pi's stdout guard).
  if (ctx.hasUI) ctx.ui.notify(text, type);
  else console.log(text);
}

function handoffReceipt(keepFromId: string | null) {
  return `The context will hand off (${keepFromId ? `keeping ${keepFromId} onward` : "starting fresh"}) if this tool batch completes.`;
}

function textResult(text: string, images: ImageContent[] = []): { content: (TextContent | ImageContent)[]; details: undefined } {
  return { content: [{ type: "text", text }, ...images], details: undefined };
}

export default function (pi: ExtensionAPI) {
  pi.registerFlag(autoCompactFlag, {
    type: "boolean",
    default: false,
    description: "Keep Pi's threshold auto-compaction. FreeHand leaves it off; overflow recovery stays on either way.",
  });

  pi.registerCommand("freehand", {
    description: "Show FreeHand context status for this session",
    getArgumentCompletions: (prefix) => ("status".startsWith(prefix) ? [{ value: "status", label: "status" }] : null),
    handler: async (args, ctx) => {
      const sub = args.trim();
      if (sub && sub !== "status") {
        notify(ctx, "Usage: /freehand [status]", "warning");
        return;
      }
      notify(ctx, statusReport(ctx, Boolean(pi.getFlag(autoCompactFlag))), "info");
    },
  });

  pi.registerTool({
    name: toolName,
    label: "Manage context",
    description: "Manage your own context: inspect usage and active entries in chronological order, shorten or drop earlier entries, recall an original user, assistant, tool-result, or custom entry (including images), or hand off to a fresh or partially kept context starting from your summary.",
    promptGuidelines: [
      "Your context is yours to manage. After each tool turn, a [context_freehand] line reports turn count, context size, session usage, and elapsed time. Use context_freehand to inspect active entries in order, rewrite (shorten) or drop any earlier entry, including a whole user exchange that no longer matters, or handoff (optionally passing id to keep from a later entry onward) when a phase ends. inspect with archived=true lists what you removed; original user, assistant, tool-result, and custom entries stay recallable by ID; summaries and ! bash output do not.",
      "Each edit invalidates the prompt cache after the edited entry, and a shorten summary also stays in your call, so edit large entries and batch edits together.",
      "Call handoff alone, after reading every result you need: everything before id (or everything so far if id is omitted, including parallel tool results) moves behind the summary; its user, assistant, tool-result, and custom entries stay recallable by ID. A handoff summary must stand alone: goal, user requirements, progress, key decisions, next steps, exact paths and errors, and IDs of entries you may want to recall.",
    ],
    exposure: "model-only",
    parameters: Type.Object({
      action: StringEnum(["inspect", "shorten", "drop", "recall", "handoff"] as const),
      id: Type.Optional(Type.String({
        description: "Session entry ID from inspect. Required for shorten, drop, and recall. Optional for handoff: keep this entry (user, assistant, or custom, not the first message in context) and everything after it verbatim, so the summary must cover everything before it; omit to start fresh from the summary alone.",
      })),
      summary: Type.Optional(Type.String({
        minLength: 1,
        maxLength: summaryLimit,
        description: `Your replacement text for shorten or handoff, up to ${summaryLimit} characters.`,
      })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Page offset for inspect (entry index) or recall (character offset). Use the next offset returned by the previous page." })),
      archived: Type.Optional(Type.Boolean({ description: "For inspect: list entries no longer in context (dropped, shortened originals stay active, pre-handoff or pre-compaction) so you can recall them." })),
    }),
    async execute(callId, params, _signal, _onUpdate, ctx) {
      const summary = params.summary?.trim();
      if (params.action === "recall") {
        const id = params.id;
        if (!id) throw new Error("A session entry ID is required.");
        const content = sourceContent(ctx.sessionManager.getBranch().find((entry) => entry.id === id));
        if (content === undefined) throw new Error("No message entry with that ID on this branch.");
        const original = render(content);
        const offset = params.offset ?? 0;
        if (offset > original.length || (offset > 0 && (original.codePointAt(offset - 1) ?? 0) > 0xffff)) {
          throw new Error("Invalid recall offset. Use an offset returned by recall.");
        }
        let end = Math.min(offset + pageSize, original.length);
        if ((original.codePointAt(end - 1) ?? 0) > 0xffff) end--;
        const images: ImageContent[] = offset === 0 && Array.isArray(content)
          ? content.filter((block): block is ImageContent => block.type === "image")
          : [];
        const imageNote = images.length ? `; ${images.length} image${images.length === 1 ? "" : "s"} attached` : "";
        const page = end < original.length ? `Next offset: ${end}.` : "End of output.";
        return textResult(`Original entry ${id} (${offset}–${end} of ${original.length}${imageNote}). ${page}\n\n${original.slice(offset, end)}`, images);
      }

      const projected = ctx.sessionManager.buildSessionProjection().entries;
      const allEditable = editable(projected);
      const currentAssistant = allEditable.findLast(({ message }) =>
        message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.id === callId)
      );
      const busy = new Set(currentAssistant ? toolGroup(allEditable, currentAssistant).map((entry) => entry.id) : []);
      const entries = allEditable.filter((entry) => !busy.has(entry.id));

      if (params.action === "inspect") {
        // Entries on this branch that no longer reach the model: dropped, or behind a handoff or /compact.
        const visible = new Set(allEditable.map((entry) => entry.id));
        const archived = archivedEntries(ctx.sessionManager.getBranch(), visible, busy);
        const list = params.archived
          ? archived
          : entries.map(({ id, message }) => ({ id, label: message.role === "toolResult" ? `tool ${message.toolName}` : message.role, content: message.content }));
        const readOnly = params.archived ? undefined : readOnlySummary(projected);
        const readOnlyLines = [
          ...(readOnly ? [readOnly] : []),
          ...(!params.archived && archived.length ? [`Archived: ${archived.length} (inspect archived=true, then recall by id)`] : []),
        ];
        if (!list.length) return textResult([meter(ctx), ...readOnlyLines, params.archived ? "No archived entries." : "No editable entries."].join("\n"));
        const offset = params.offset ?? 0;
        if (offset >= list.length) throw new Error(`Invalid inspect offset. ${params.archived ? "Archived" : "Active"} entries: ${list.length}.`);
        const sized = list.map((entry, index) => ({ ...entry, index: index + 1, size: size(entry.content) }));
        const slice = sized.slice(offset, offset + inspectPageSize);
        const end = offset + slice.length;
        const more = end < list.length ? `; next offset: ${end}` : "";
        const header = `${params.archived ? "Archived" : "Active"} entries (${offset + 1}–${end} of ${list.length}, oldest first${more}):`;
        const largest = list.length > inspectPageSize
          ? [`Largest: ${[...sized].sort((a, b) => b.size - a.size).slice(0, 5).map((e) => `#${e.index} ${e.id} (${e.size} chars)`).join(", ")}`]
          : [];
        const lines = slice.map(({ index, id, label, content, size }) =>
          `#${index}  ${id}  ${label}  ${size} chars  ${render(content).slice(0, 100).toWellFormed().replace(/\s+/g, " ")}`
        );
        return textResult([meter(ctx), ...readOnlyLines, header, ...largest, ...lines].join("\n"));
      }

      if (params.action === "handoff") {
        if (!summary || summary.length > summaryLimit) throw new Error(`A handoff needs a summary of 1–${summaryLimit} characters.`);
        const keepFromId = params.id ?? null;
        if (keepFromId !== null && !validKeepFrom(projected, entries, keepFromId)) {
          throw new Error("Invalid handoff id. Pass a user, assistant, or custom entry that is not the first message in context, or omit id to start fresh.");
        }
        // A sibling result would be archived before you read it, so handoff must be the turn's only call.
        if (currentAssistant?.message.role !== "assistant" || currentAssistant.message.content.filter((block) => block.type === "toolCall").length > 1) {
          throw new Error("Call handoff alone in its own turn, after reading every tool result you need. Nothing was handed off.");
        }
        return {
          ...textResult(handoffReceipt(keepFromId)),
          details: { action: "handoff", summary, keepFromId } satisfies Action,
        };
      }

      const id = params.id;
      if (!id) throw new Error("A session entry ID is required.");
      if (params.action === "shorten") {
        const target = entries.find((entry) => entry.id === id);
        if (!target) throw new Error("No editable entry with that ID in the active context.");
        // Same check turn_end applies, so a receipt never promises an edit that is then skipped.
        if (!summary || summary.length > summaryLimit) throw new Error(`Provide a non-empty summary of at most ${summaryLimit} characters.`);
        if (size(target.message.content, true) === 0) throw new Error("This entry has nothing replaceable (only signed thinking and tool calls).");
        return { ...textResult(`Edit for ${id} will apply if this tool batch completes.`), details: { action: "shorten", id, summary } satisfies Action };
      }

      const group = dropGroup(allEditable, busy, projected, id);
      if (!group) throw new Error("Cannot drop this entry: it is in your current turn, or removing it would leave two user or two assistant turns side by side. Use shorten, or drop the user message that starts its exchange instead.");
      const ids = group.map((entry) => entry.id).join(", ");
      return { ...textResult(`Drop of ${ids} will apply if this tool batch completes; recall(id) still reads the originals.`), details: { action: "drop", id } satisfies Action };
    },
  });

  pi.on("session_before_compact", (event) => {
    if (event.reason === "threshold" && !pi.getFlag(autoCompactFlag)) return { cancel: true };
  });

  pi.on("turn_end", (event, ctx) => {
    // outcome follows the assistant stopReason only, so an Escape during a sibling tool still reads "completed".
    if (event.outcome !== "completed" || !event.toolResults.length || ctx.signal?.aborted) return;
    const actions = event.toolResults.flatMap((result) =>
      result.toolName === toolName && !result.isError && isAction(result.details) ? [result.details] : []
    );
    const projected = event.context.contextEntries;
    const allEditable = editable(projected);
    const busy = new Set([event.messageEntryId, ...event.toolResultEntryIds]);
    const entries = allEditable.filter((entry) => !busy.has(entry.id));

    const only = event.toolResults.length === 1 ? actions[0] : undefined;
    const handoff = only?.action === "handoff" ? only : undefined;
    // An earlier turn_end handler already changed what the model will read; compacting over it could hide that unread.
    const contested = event.entries.some((entry) => entry.type === "compaction" || entry.type === "custom_message"
      || (entry.type === "context_edit" && entry.replacement !== null && busy.has(entry.targetId)));
    if (handoff && !contested && handoff.summary.trim() && handoff.summary.length <= summaryLimit) {
      if (handoff.keepFromId === null || validKeepFrom(projected, entries, handoff.keepFromId)) {
        // For partial handoff, omit the handoff turn itself so the summary is not duplicated inside toolCall arguments.
        const omitHandoffTurn: ContextEditEntryDraft[] = handoff.keepFromId !== null
          ? [event.messageEntryId, ...event.toolResultEntryIds].map((targetId) => ({
            type: "context_edit",
            targetId,
            replacement: null,
          }))
          : [];
        // Unread text must not vanish behind the summary: what a tool_result hook added to the receipt, and edits
        // earlier turn_end handlers made this turn to entries the handoff hides, are carried into it.
        const extra = render(event.toolResults[0].content).replace(handoffReceipt(handoff.keepFromId), "").trim();
        const keepAt = handoff.keepFromId === null ? Infinity : projected.findIndex((entry) => entry.sourceEntry.id === handoff.keepFromId);
        const hiddenEdits = event.entries.flatMap((entry) => {
          if (entry.type !== "context_edit" || !entry.replacement) return [];
          const at = projected.findIndex((p) => p.sourceEntry.id === entry.targetId);
          return at >= 0 && at < keepAt ? [`${entry.targetId}: ${render(entry.replacement.content)}`] : [];
        });
        const summary = [
          handoff.summary,
          extra && `[unread tool output]\n${extra}`,
          hiddenEdits.length && `[unread context changes]\n${hiddenEdits.join("\n")}`,
          meter(ctx, 0, 0, true),
        ].filter(Boolean).join("\n\n");
        return {
          entries: [...event.entries, { type: "compaction", summary, firstKeptEntryId: handoff.keepFromId }, ...omitHandoffTurn],
        };
      }
    }

    // A handoff that reaches here was not applied. Say so in the latest message or summary an earlier handler proposed
    // (it may hide this turn), else in the status line below; neither adds a user message of its own.
    const noteAt = handoff ? event.entries.findLastIndex((entry) => entry.type === "compaction" || entry.type === "custom_message") : -1;
    const proposed = event.entries.map((entry, i) => {
      if (i !== noteAt) return entry;
      if (entry.type === "compaction") return { ...entry, summary: `${entry.summary}\n\n${handoffNote}` };
      if (entry.type === "custom_message") {
        return { ...entry, content: typeof entry.content === "string" ? `${entry.content}\n\n${handoffNote}` : [...entry.content, { type: "text" as const, text: handoffNote }] };
      }
      return entry;
    });

    const edits = new Map<string, ContextEditEntryDraft>();
    for (const action of actions) {
      if (action.action !== "shorten") continue;
      const target = entries.find((entry) => entry.id === action.id);
      if (!target) continue;
      if (!action.summary.trim() || action.summary.length > summaryLimit || size(target.message.content, true) === 0) continue;
      edits.set(target.id, { type: "context_edit", targetId: target.id, replacement: { content: shortened(target.message, target.id, action.summary) } });
    }
    const dropped = new Set<string>();
    for (const action of actions) {
      if (action.action !== "drop") continue;
      const group = dropGroup(allEditable, busy, projected, action.id, dropped);
      if (!group) continue;
      for (const { id } of group) {
        dropped.add(id);
        edits.set(id, { type: "context_edit", targetId: id, replacement: null });
      }
    }

    let savedChars = 0;
    for (const [id, edit] of edits) {
      const before = entries.find((entry) => entry.id === id);
      if (!before) continue;
      savedChars += size(before.message.content) - (edit.replacement ? size(edit.replacement.content) : 0);
    }

    // Attach status to the turn's last toolResult instead of adding a standalone user custom_message so
    // Bedrock/Gemini/strict providers never see consecutive user turns and dropped turns take their status with them.
    // shortcut: with --freehand-auto-compact, Pi's pre-turn threshold check sees this context_edit and estimates tokens via chars/4 until the next assistant response; revisit if Pi adds a usage-neutral status hook.
    const lastToolId = event.toolResultEntryIds.at(-1);
    const lastTool = lastToolId ? allEditable.find((entry) => entry.id === lastToolId) : undefined;
    const statusEdit: ContextEditEntryDraft[] = lastTool?.message.role === "toolResult"
      ? [{
        type: "context_edit",
        targetId: lastTool.id,
        replacement: { content: [...lastTool.message.content, { type: "text", text: meter(ctx, savedChars, edits.size) + (handoff && noteAt < 0 ? handoffNotApplied : "") }] },
      }]
      : [];
    return { entries: [...proposed, ...edits.values(), ...statusEdit] };
  });
}
