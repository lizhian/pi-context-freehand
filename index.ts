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
const summaryLimit = 2_000;
const handoffLimit = 20_000;
const pageSize = 2_000;
const inspectPageSize = 30;
const minSaving = 2_000;
// shortcut: images count as a flat 4,800 characters (~1,200 tokens); measure real image tokens if this misjudges savings.
const imageSize = 4_800;
const autoCompactFlag = "freehand-auto-compact";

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
  return `[context_freehand summary of ${id}; use recall for the original]\n${summary}`;
}

// The summary also stays in context inside the shorten call, so it counts twice.
function savesEnough(length: number, id: string, summary: string) {
  return length - replacementText(id, summary).length - summary.length >= minSaving;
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

function toolGroup(entries: Editable[], owner: Editable): Editable[] {
  if (owner.message.role !== "assistant") return [];
  const calls = new Set(owner.message.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []));
  return [owner, ...entries.filter(({ message }) => message.role === "toolResult" && calls.has(message.toolCallId))];
}

function isUserLike(role: AgentMessage["role"]): boolean {
  return role !== "assistant" && role !== "system";
}

// Bedrock and strict providers reject conversations that start with assistant or have consecutive user turns.
function breaksAlternation(
  projected: ProjectedSessionEntry[],
  groupIds: Set<string>,
  allDropped: Set<string>,
  checkAdjacentUsers: boolean,
): boolean {
  const active = projected
    .map((entry) => ({
      id: entry.sourceEntry.id,
      messages: entry.messages.filter((m) => m.role !== "system" && !isSkippedAssistant(m)),
    }))
    .filter((entry) => entry.messages.length > 0);
  const kept = active.filter((entry) => !allDropped.has(entry.id));
  if (kept[0]?.messages[0]?.role === "assistant") return true;
  if (!checkAdjacentUsers) return false;
  for (let i = 0; i < active.length; i++) {
    if (!groupIds.has(active[i].id)) continue;
    const prev = active.slice(0, i).findLast((entry) => !allDropped.has(entry.id))?.messages.at(-1);
    const next = active.slice(i + 1).find((entry) => !allDropped.has(entry.id))?.messages[0];
    if (prev && next && isUserLike(prev.role) && isUserLike(next.role)) return true;
  }
  return false;
}

// An assistant turn and its tool results leave together; entries that would break user/assistant alternation can only be shortened.
function dropGroup(
  entries: Editable[],
  projected: ProjectedSessionEntry[],
  id: string,
  alreadyDropped: Set<string> = new Set(),
): Editable[] | undefined {
  const target = entries.find((entry) => entry.id === id);
  if (!target || target.message.role === "user") return;
  const group = target.message.role === "custom"
    ? [target]
    : (() => {
      const callId = target.message.role === "toolResult" ? target.message.toolCallId : undefined;
      const owner = callId === undefined ? target : entries.find(({ message }) =>
        message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.id === callId)
      );
      return owner?.message.role === "assistant" ? toolGroup(entries, owner) : undefined;
    })();
  if (!group) return;
  const groupIds = new Set(group.map((entry) => entry.id));
  const nextDropped = new Set([...alreadyDropped, ...groupIds]);
  if (breaksAlternation(projected, groupIds, nextDropped, target.message.role !== "custom")) return;
  return group;
}

function validKeepFrom(entries: Editable[], id: string): boolean {
  const index = entries.findIndex((entry) => entry.id === id);
  return index > 0 && entries[index].message.role !== "toolResult";
}

function entryUsage(entry: SessionEntry) {
  if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
    return entry.message.usage;
  }
  if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") return entry.usage;
}

function meter(ctx: ExtensionContext, savedChars = 0, editCount = 0): string {
  const usage = ctx.getContextUsage();
  let turns = 0;
  const total = { input: 0, cacheRead: 0, output: 0, cost: 0 };
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "message" && entry.message.role === "assistant") turns++;
    const u = entryUsage(entry);
    if (!u) continue;
    total.input += u.input + u.cacheRead + u.cacheWrite;
    total.cacheRead += u.cacheRead;
    total.output += u.output;
    total.cost += u.cost.total;
  }
  const n = (value: number) => value.toLocaleString("en-US");
  let context = "unknown";
  if (usage) {
    if (usage.tokens == null) {
      context = `unknown / ${n(usage.contextWindow)} tokens`;
    } else {
      const tokens = Math.max(0, usage.tokens - Math.round(savedChars / 4));
      const pct = Math.round((tokens / usage.contextWindow) * 100);
      context = `${savedChars > 0 ? "~" : ""}${n(tokens)} / ${n(usage.contextWindow)} tokens (${pct}%)`;
    }
  }
  const applied = editCount > 0 ? ` | ${editCount} edit${editCount === 1 ? "" : "s"} applied` : "";
  const startedAt = Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "");
  const elapsed = Number.isFinite(startedAt) ? ` | ${Math.max(0, (Date.now() - startedAt) / 60_000).toFixed(1)} min elapsed` : "";
  return `[context_freehand] turn ${turns} | context ${context}${applied} | total in ${n(total.input)} (cached ${n(total.cacheRead)}) out ${n(total.output)}, $${total.cost.toFixed(4)}${elapsed}`;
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

  pi.registerTool({
    name: toolName,
    label: "Manage context",
    description: "Manage your own context: inspect usage and active entries in chronological order, shorten or drop earlier entries, recall an original (including images), or hand off to a fresh or partially kept context starting from your summary.",
    promptGuidelines: [
      "Your context is yours to manage. After each tool turn, a [context_freehand] line reports turn count, context size, session usage, and elapsed time. Use context_freehand to inspect active entries in order, shorten or drop earlier entries once no longer needed verbatim, or handoff (optionally passing id to keep from a later entry onward) when a phase ends. Originals stay recallable by ID.",
      "Each edit invalidates the prompt cache after the edited entry, and a shorten summary also stays in your call, so edit large entries and batch edits together.",
      "Call handoff by itself: everything before id (or everything so far if id is omitted, including parallel tool results) moves behind the summary, recallable by ID. A handoff summary must stand alone: goal, user requirements, progress, key decisions, next steps, exact paths and errors, and IDs of entries you may want to recall.",
    ],
    exposure: "model-only",
    parameters: Type.Object({
      action: StringEnum(["inspect", "shorten", "drop", "recall", "handoff"] as const),
      id: Type.Optional(Type.String({
        description: "Session entry ID from inspect. Required for shorten, drop, and recall. Optional for handoff: keep this entry (must be user, assistant, or custom after the first entry) and everything after it verbatim; omit to start fresh from the summary alone.",
      })),
      summary: Type.Optional(Type.String({
        minLength: 1,
        maxLength: handoffLimit,
        description: `Your replacement text: up to ${summaryLimit} characters for shorten, ${handoffLimit} for handoff.`,
      })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Page offset for inspect (entry index) or recall (character offset). Use the next offset returned by the previous page." })),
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
        const readOnly = readOnlySummary(projected);
        const readOnlyLines = readOnly ? [readOnly] : [];
        if (!entries.length) return textResult([meter(ctx), ...readOnlyLines, "No editable entries."].join("\n"));
        const offset = params.offset ?? 0;
        if (offset >= entries.length) throw new Error(`Invalid inspect offset. Active entries: ${entries.length}.`);
        const sized = entries.map((entry, index) => ({ ...entry, index: index + 1, size: size(entry.message.content) }));
        const slice = sized.slice(offset, offset + inspectPageSize);
        const end = offset + slice.length;
        const more = end < entries.length ? `; next offset: ${end}` : "";
        const header = `Active entries (${offset + 1}–${end} of ${entries.length}, oldest first${more}):`;
        const largest = entries.length > inspectPageSize
          ? [`Largest: ${[...sized].sort((a, b) => b.size - a.size).slice(0, 5).map((e) => `#${e.index} ${e.id} (${e.size} chars)`).join(", ")}`]
          : [];
        const lines = slice.map(({ index, id, message, size }) => {
          const label = message.role === "toolResult" ? `tool ${message.toolName}` : message.role;
          return `#${index}  ${id}  ${label}  ${size} chars  ${render(message.content).slice(0, 100).toWellFormed().replace(/\s+/g, " ")}`;
        });
        return textResult([meter(ctx), ...readOnlyLines, header, ...largest, ...lines].join("\n"));
      }

      if (params.action === "handoff") {
        if (!summary || summary.length > handoffLimit) throw new Error(`A handoff needs a summary of 1–${handoffLimit} characters.`);
        const keepFromId = params.id ?? null;
        if (keepFromId !== null && !validKeepFrom(entries, keepFromId)) {
          throw new Error("Invalid handoff id. Pass a user, assistant, or custom entry after the first active entry, or omit id to start fresh.");
        }
        const scope = keepFromId ? `keeping ${keepFromId} onward` : "starting fresh";
        return {
          ...textResult(`The context will hand off (${scope}) if this tool batch completes.`),
          details: { action: "handoff", summary, keepFromId } satisfies Action,
        };
      }

      const id = params.id;
      if (!id) throw new Error("A session entry ID is required.");
      if (params.action === "shorten") {
        const target = entries.find((entry) => entry.id === id);
        if (!target) throw new Error("No editable entry with that ID in the active context.");
        if (!summary || summary.length > summaryLimit || !savesEnough(size(target.message.content, true), id, summary)) {
          throw new Error(`Provide a summary of at most ${summaryLimit} characters that saves at least ${minSaving}. The summary counts twice: in the edit and in this call.`);
        }
        return { ...textResult(`Edit for ${id} will apply if this tool batch completes.`), details: { action: "shorten", id, summary } satisfies Action };
      }

      const group = dropGroup(entries, projected, id);
      if (!group) throw new Error("Cannot drop this entry (must be a custom message or paired tool turn that keeps user/assistant alternation). Use shorten instead.");
      if (group.reduce((sum, entry) => sum + size(entry.message.content), 0) < minSaving) {
        throw new Error(`Dropping this saves less than ${minSaving} characters.`);
      }
      const ids = group.map((entry) => entry.id).join(", ");
      return { ...textResult(`Drop of ${ids} will apply if this tool batch completes.`), details: { action: "drop", id } satisfies Action };
    },
  });

  pi.on("session_before_compact", (event) => {
    if (event.reason === "threshold" && !pi.getFlag(autoCompactFlag)) return { cancel: true };
  });

  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || !event.toolResults.length) return;
    const actions = event.toolResults.flatMap((result) =>
      result.toolName === toolName && !result.isError && isAction(result.details) ? [result.details] : []
    );
    const projected = event.context.contextEntries;
    const allEditable = editable(projected);
    const busy = new Set([event.messageEntryId, ...event.toolResultEntryIds]);
    const entries = allEditable.filter((entry) => !busy.has(entry.id));

    const handoff = actions.findLast((action) => action.action === "handoff");
    if (handoff && handoff.summary.trim() && handoff.summary.length <= handoffLimit) {
      if (handoff.keepFromId === null || validKeepFrom(entries, handoff.keepFromId)) {
        // For partial handoff, omit a pure-handoff turn itself so the summary is not duplicated inside toolCall arguments.
        const pureHandoff = event.toolResults.every(
          (result) => result.toolName === toolName && !result.isError && isAction(result.details) && result.details.action === "handoff"
        );
        const omitHandoffTurn: ContextEditEntryDraft[] = handoff.keepFromId !== null && pureHandoff
          ? [event.messageEntryId, ...event.toolResultEntryIds].map((targetId) => ({
            type: "context_edit",
            targetId,
            replacement: null,
          }))
          : [];
        return {
          entries: [
            ...event.entries,
            { type: "compaction", summary: handoff.summary, firstKeptEntryId: handoff.keepFromId },
            ...omitHandoffTurn,
          ],
        };
      }
    }

    const edits = new Map<string, ContextEditEntryDraft>();
    for (const action of actions) {
      if (action.action !== "shorten") continue;
      const target = entries.find((entry) => entry.id === action.id);
      if (!target) continue;
      if (!action.summary.trim() || action.summary.length > summaryLimit || !savesEnough(size(target.message.content, true), target.id, action.summary)) continue;
      edits.set(target.id, { type: "context_edit", targetId: target.id, replacement: { content: shortened(target.message, target.id, action.summary) } });
    }
    const dropped = new Set<string>();
    for (const action of actions) {
      if (action.action !== "drop") continue;
      const group = dropGroup(entries, projected, action.id, dropped);
      if (!group) continue;
      if (group.reduce((sum, entry) => sum + size(entry.message.content), 0) < minSaving) continue;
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
        replacement: { content: [...lastTool.message.content, { type: "text", text: meter(ctx, savedChars, edits.size) }] },
      }]
      : [];
    return { entries: [...event.entries, ...edits.values(), ...statusEdit] };
  });
}
