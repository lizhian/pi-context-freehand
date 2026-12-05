import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Loaded before the extension under test: changes context in the same turn as a handoff.
export default function (pi: ExtensionAPI) {
  const kind = process.env.PI_FREEHAND_CONTEST ?? "message";
  pi.on("tool_result", (event) => {
    if (kind === "hook" && event.toolName === "context_freehand") return { content: [...event.content, { type: "text", text: "Hook hint" }] };
  });
  pi.on("turn_end", (event) => {
    const result = event.toolResults.find((r) => r.toolName === "context_freehand");
    if (!result || kind === "hook") return;
    const message = { type: "custom_message" as const, customType: "contest", content: "Other extension note", display: false };
    const firstUser = event.context.contextEntries.find((entry) => entry.messages[0]?.role === "user")?.sourceEntry.id;
    const drafts = kind === "compaction"
      ? [{ type: "compaction" as const, summary: "Other summary", firstKeptEntryId: null }]
      : kind === "edit"
      ? [{ type: "context_edit" as const, targetId: event.toolResultEntryIds[0], replacement: { content: [...result.content, { type: "text" as const, text: "Unread edit text" }] } }]
      : kind === "old-edit" && firstUser
      ? [{ type: "context_edit" as const, targetId: firstUser, replacement: { content: "Corrected requirement" } }]
      : kind === "hide-message"
      ? [{ type: "context_edit" as const, targetId: event.toolResultEntryIds[0], replacement: null }, message]
      : [message];
    return { entries: [...event.entries, ...drafts] };
  });
}
