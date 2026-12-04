import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { StringEnum, type TextContent } from "@earendil-works/pi-ai";
import type {
  ContextEditableContent,
  ContextEditEntryDraft,
  CustomMessageEntryDraft,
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
const minSaving = 2_000;
// shortcut: images count as a flat 4,800 characters (~1,200 tokens); measure real image tokens if this misjudges savings.
const imageSize = 4_800;
const autoCompactFlag = "freehand-auto-compact";

type Action =
  | { action: "shorten"; id: string; summary: string }
  | { action: "drop"; id: string }
  | { action: "handoff"; summary: string };
type EditableMessage = Extract<AgentMessage, { role: "user" | "assistant" | "toolResult" | "custom" }>;
type Editable = { id: string; message: EditableMessage };

function isEditable(message: AgentMessage | undefined): message is EditableMessage {
  return ["user", "assistant", "toolResult", "custom"].includes(message?.role ?? "");
}

function isAction(value: unknown): value is Action {
  if (!value || typeof value !== "object" || !("action" in value)) return false;
  const v = value as Record<string, unknown>;
  if (v.action === "handoff") return typeof v.summary === "string";
  if (v.action === "drop") return typeof v.id === "string";
  if (v.action === "shorten") return typeof v.id === "string" && typeof v.summary === "string";
  return false;
}

function sourceContent(entry: SessionEntry | undefined): ContextEditableContent | undefined {
  if (entry?.type === "custom_message" && entry.customType !== toolName) return entry.content;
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

// Keep tool calls (for pairing) and signed/redacted thinking blocks (required by Anthropic extended thinking).
function shortened(message: EditableMessage, id: string, summary: string): ContextEditableContent {
  const text = replacementText(id, summary);
  if (message.role !== "assistant") return text;
  const thinking = message.content.filter(isSignedThinking);
  const calls = message.content.filter((block) => block.type === "toolCall");
  return [...thinking, { type: "text", text }, ...calls];
}

function editable(entries: ProjectedSessionEntry[]): Editable[] {
  return entries.flatMap(({ sourceEntry, messages }) =>
    sourceContent(sourceEntry) !== undefined && isEditable(messages[0]) ? [{ id: sourceEntry.id, message: messages[0] }] : []
  );
}

// An assistant message and its tool results leave together; user messages can only be shortened.
function dropGroup(entries: Editable[], id: string): Editable[] | undefined {
  const target = entries.find((entry) => entry.id === id);
  if (!target || target.message.role === "user") return;
  if (target.message.role === "custom") return [target];
  const callId = target.message.role === "toolResult" ? target.message.toolCallId : undefined;
  const owner = callId === undefined ? target : entries.find(({ message }) =>
    message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.id === callId)
  );
  if (owner?.message.role !== "assistant") return;
  const calls = new Set(owner.message.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []));
  return [owner, ...entries.filter(({ message }) => message.role === "toolResult" && calls.has(message.toolCallId))];
}

function meter(ctx: ExtensionContext, savedChars = 0, editCount = 0): string {
  const usage = ctx.getContextUsage();
  let turns = 0;
  const total = { input: 0, cacheRead: 0, output: 0, cost: 0 };
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    turns++;
    const { input, cacheRead, cacheWrite, output, cost } = entry.message.usage;
    total.input += input + cacheRead + cacheWrite;
    total.cacheRead += cacheRead;
    total.output += output;
    total.cost += cost.total;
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
  return `[context_freehand] turn ${turns} | context ${context}${applied} | total in ${n(total.input)} (cached ${n(total.cacheRead)}) out ${n(total.output)}, $${total.cost.toFixed(4)}`;
}

function textResult(text: string): { content: TextContent[]; details: undefined } {
  return { content: [{ type: "text", text }], details: undefined };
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
    description: "Manage your own context: inspect usage and the largest entries, shorten or drop earlier entries, recall an original, or hand off to a fresh context that starts from your summary.",
    promptGuidelines: [
      "Your context is yours to manage. After each tool turn, a [context_freehand] line reports turn count, context size, and session usage. Use context_freehand to shorten or drop earlier entries (tool results, assistant messages, user messages) once they are no longer needed verbatim, or handoff to restart from your own summary when a phase ends. Originals stay recallable by ID.",
      "Each edit invalidates the prompt cache after the edited entry, and a shorten summary also stays in your call, so edit large entries and batch edits together.",
      "Call handoff by itself: everything before it (including parallel tool results) moves behind the summary, recallable by ID. A handoff summary must stand alone: goal, user requirements, progress, key decisions, next steps, exact paths and errors, and IDs of entries you may want to recall.",
    ],
    exposure: "model-only",
    parameters: Type.Object({
      action: StringEnum(["inspect", "shorten", "drop", "recall", "handoff"] as const),
      id: Type.Optional(Type.String({ description: "Session entry ID from inspect. Required for shorten, drop and recall." })),
      summary: Type.Optional(Type.String({
        minLength: 1,
        maxLength: handoffLimit,
        description: `Your replacement text: up to ${summaryLimit} characters for shorten, ${handoffLimit} for handoff.`,
      })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Recall offset. Use the next offset returned by the previous page." })),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      const summary = params.summary?.trim();
      if (params.action === "inspect") {
        const lines = editable(ctx.sessionManager.buildSessionProjection().entries)
          .map((entry) => ({ ...entry, size: size(entry.message.content) }))
          .sort((a, b) => b.size - a.size)
          .slice(0, 10)
          .map(({ id, message, size }) => {
            const label = message.role === "toolResult" ? `tool ${message.toolName}` : message.role;
            return `${id}  ${label}  ${size} chars  ${render(message.content).slice(0, 100).toWellFormed().replace(/\s+/g, " ")}`;
          });
        return textResult([meter(ctx), lines.length ? "Largest entries:" : "No editable entries.", ...lines].join("\n"));
      }

      if (params.action === "handoff") {
        if (!summary || summary.length > handoffLimit) throw new Error(`A handoff needs a summary of 1–${handoffLimit} characters.`);
        return { ...textResult("The context will restart from your summary if this tool batch completes."), details: { action: "handoff", summary } satisfies Action };
      }

      const id = params.id;
      if (!id) throw new Error("A session entry ID is required.");
      if (params.action === "recall") {
        const content = sourceContent(ctx.sessionManager.getBranch().find((entry) => entry.id === id));
        if (content === undefined) throw new Error("No message entry with that ID on this branch.");
        const original = render(content);
        const offset = params.offset ?? 0;
        if (offset > original.length || (offset > 0 && (original.codePointAt(offset - 1) ?? 0) > 0xffff)) {
          throw new Error("Invalid recall offset. Use an offset returned by recall.");
        }
        let end = Math.min(offset + pageSize, original.length);
        if ((original.codePointAt(end - 1) ?? 0) > 0xffff) end--;
        const page = end < original.length ? `Next offset: ${end}.` : "End of output.";
        return textResult(`Original entry ${id} (${offset}–${end} of ${original.length}). ${page}\n\n${original.slice(offset, end)}`);
      }

      const entries = editable(ctx.sessionManager.buildSessionProjection().entries);
      if (params.action === "shorten") {
        const target = entries.find((entry) => entry.id === id);
        if (!target) throw new Error("No editable entry with that ID in the active context.");
        if (!summary || summary.length > summaryLimit || !savesEnough(size(target.message.content, true), id, summary)) {
          throw new Error(`Provide a summary of at most ${summaryLimit} characters that saves at least ${minSaving}. The summary counts twice: in the edit and in this call.`);
        }
        return { ...textResult(`Edit for ${id} will apply if this tool batch completes.`), details: { action: "shorten", id, summary } satisfies Action };
      }

      const group = dropGroup(entries, id);
      if (!group) throw new Error("No droppable entry with that ID. User messages can only be shortened.");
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
    const handoff = actions.findLast((action) => action.action === "handoff");
    if (handoff && handoff.summary.trim() && handoff.summary.length <= handoffLimit) {
      return { entries: [...event.entries, { type: "compaction", summary: handoff.summary, firstKeptEntryId: null }] };
    }

    const entries = editable(event.context.contextEntries);
    const busy = new Set([event.messageEntryId, ...event.toolResultEntryIds]);
    const edits = new Map<string, ContextEditEntryDraft>();
    for (const action of actions) {
      if (action.action !== "shorten") continue;
      const target = entries.find((entry) => entry.id === action.id);
      if (!target || busy.has(target.id)) continue;
      if (!action.summary.trim() || action.summary.length > summaryLimit || !savesEnough(size(target.message.content, true), target.id, action.summary)) continue;
      edits.set(target.id, { type: "context_edit", targetId: target.id, replacement: { content: shortened(target.message, target.id, action.summary) } });
    }
    for (const action of actions) {
      if (action.action !== "drop") continue;
      const group = dropGroup(entries, action.id);
      if (!group || group.some((entry) => busy.has(entry.id))) continue;
      if (group.reduce((sum, entry) => sum + size(entry.message.content), 0) < minSaving) continue;
      for (const { id } of group) edits.set(id, { type: "context_edit", targetId: id, replacement: null });
    }

    let savedChars = 0;
    for (const [id, edit] of edits) {
      const before = entries.find((entry) => entry.id === id);
      if (!before) continue;
      savedChars += size(before.message.content) - (edit.replacement ? size(edit.replacement.content) : 0);
    }
    const status: CustomMessageEntryDraft = {
      type: "custom_message",
      customType: toolName,
      content: meter(ctx, savedChars, edits.size),
      display: false,
    };
    return { entries: [...event.entries, ...edits.values(), status] };
  });
}
