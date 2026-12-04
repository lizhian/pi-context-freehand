import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { StringEnum, type TextContent } from "@earendil-works/pi-ai";
import type {
  ContextEditEntryDraft,
  ExtensionAPI,
  ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const toolName = "context_freehand";
const summaryLimit = 2_000;
const pageSize = 2_000;
const minSaving = 2_000;

function replacementText(id: string, summary: string) {
  return `[context_freehand summary of ${id}; use recall for the original]\n${summary}`;
}

// The summary also stays in context inside the shorten call, so it counts twice.
function savesEnough(length: number, id: string, summary: string) {
  return length - replacementText(id, summary).length - summary.length >= minSaving;
}

function textOutput(message: AgentMessage | undefined): string | undefined {
  if (message?.role !== "toolResult") return;
  if (!message.content.every((block): block is TextContent => block.type === "text")) return;
  return message.content.map((block) => block.text).join("\n");
}

function candidates(entries: ProjectedSessionEntry[]) {
  return entries.flatMap(({ sourceEntry, messages }) => {
    if (sourceEntry.type !== "message" || sourceEntry.message.role !== "toolResult") return [];
    if (textOutput(sourceEntry.message) === undefined) return [];
    const text = textOutput(messages[0]);
    return text ? [{ id: sourceEntry.id, tool: sourceEntry.message.toolName, text }] : [];
  });
}

function textResult(text: string): { content: TextContent[]; details: undefined } {
  return { content: [{ type: "text", text }], details: undefined };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: toolName,
    label: "Manage context",
    description: "Inspect context usage and long tool outputs, shorten a completed text tool result using your own summary, or recall a page of original output.",
    promptGuidelines: [
      "When a phase is complete and a bulky tool output is no longer useful verbatim, you can use context_freehand to shorten it. Preserve facts needed to continue, and recall the original by ID if needed.",
      "Only shorten large outputs: each edit invalidates the prompt cache after the edited entry, and the summary also stays in your shorten call.",
    ],
    exposure: "model-only",
    parameters: Type.Object({
      action: StringEnum(["inspect", "shorten", "recall"] as const),
      id: Type.Optional(Type.String({ description: "Session entry ID from inspect." })),
      summary: Type.Optional(Type.String({ minLength: 1, maxLength: summaryLimit, description: "Shorter replacement text for shorten." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Recall offset. Use the next offset returned by the previous page." })),
    }),
    async execute(_callId, params, _signal, _onUpdate, ctx) {
      if (params.action === "inspect") {
        const usage = ctx.getContextUsage();
        const meter = usage?.tokens != null
          ? `Estimated context: ${usage.tokens} / ${usage.contextWindow} tokens.`
          : "Context usage is currently unknown.";
        const outputs = candidates(ctx.sessionManager.buildSessionProjection().entries)
          .sort((a, b) => b.text.length - a.text.length)
          .slice(0, 8)
          .map(({ id, tool, text }) => `${id}  ${tool}  ${text.length} chars  ${text.slice(0, 100).toWellFormed().replace(/\s+/g, " ")}`);
        return textResult([meter, outputs.length ? "Largest eligible outputs:" : "No eligible text outputs.", ...outputs].join("\n"));
      }

      if (!params.id) throw new Error("A session entry ID is required.");
      if (params.action === "recall") {
        const entry = ctx.sessionManager.getBranch().find(({ id }) => id === params.id);
        const original = textOutput(entry?.type === "message" ? entry.message : undefined);
        if (original === undefined) throw new Error("No original text tool result with that ID on this branch.");
        const offset = params.offset ?? 0;
        if (offset > original.length || (offset > 0 && (original.codePointAt(offset - 1) ?? 0) > 0xffff)) {
          throw new Error("Invalid recall offset. Use an offset returned by recall.");
        }
        let end = Math.min(offset + pageSize, original.length);
        if ((original.codePointAt(end - 1) ?? 0) > 0xffff) end--;
        const page = end < original.length ? `Next offset: ${end}.` : "End of output.";
        return textResult(`Original tool output ${params.id} (${offset}–${end} of ${original.length}). ${page}\n\n${original.slice(offset, end)}`);
      }

      const target = candidates(ctx.sessionManager.buildSessionProjection().entries).find(({ id }) => id === params.id);
      if (!target) throw new Error("No eligible text tool result with that ID in the active context.");
      const summary = params.summary?.trim();
      if (!summary || !savesEnough(target.text.length, target.id, summary)) {
        throw new Error(`Provide a non-empty summary that saves at least ${minSaving} characters. The summary counts twice: in the edit and in this call.`);
      }
      return {
        ...textResult(`Edit for ${target.id} will apply if this tool batch completes.`),
        details: { targetId: target.id, summary },
      };
    },
  });

  pi.on("turn_end", (event) => {
    if (event.outcome !== "completed") return;
    const results = event.toolResults.filter((result) => result.toolName === toolName && !result.isError && result.details);
    if (!results.length) return;
    const active = new Map(candidates(event.context.contextEntries).map(({ id, text }) => [id, text.length]));
    const currentBatch = new Set(event.toolResultEntryIds);
    const edits = new Map<string, ContextEditEntryDraft>();
    for (const result of results) {
      const details = result.details;
      if (!details || typeof details !== "object" || !("targetId" in details) || !("summary" in details)) continue;
      const { targetId, summary } = details;
      if (typeof targetId !== "string" || typeof summary !== "string" || currentBatch.has(targetId)) continue;
      if (!summary.trim() || summary.length > summaryLimit || !savesEnough(active.get(targetId) ?? 0, targetId, summary)) continue;
      edits.set(targetId, { type: "context_edit", targetId, replacement: { content: replacementText(targetId, summary) } });
    }
    if (edits.size) return { entries: [...event.entries, ...edits.values()] };
  });
}
