import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const original = "a".repeat(1_999) + "🧪" + "Original failure details" + "b".repeat(3_000);
const summary = "One test failed. See the original output for the details.";
const edited = (id: string) => `[context_freehand summary of ${id}; use recall for the original]\n${summary}`;
const logId = "log-call";
const tool = "context_freehand";

function call(name: string, args: Record<string, unknown>, id: string) {
  return fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
}

export default function (pi: ExtensionAPI) {
  let targetId = "";
  pi.on("session_start", (_event, ctx) => {
    const source = ctx.sessionManager.getBranch().find((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === logId
    );
    if (source) targetId = source.id;
  });
  pi.on("turn_end", (event, ctx) => {
    if (!event.toolResults.some(({ toolCallId }) => toolCallId === logId)) return;
    const source = ctx.sessionManager.getBranch().find((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === logId
    );
    assert.ok(source);
    targetId = source.id;
  });
  pi.registerTool({
    name: "make_log",
    label: "Make log",
    description: "Return the test fixture.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: original }], details: undefined };
    },
  });

  const faux = fauxProvider({ models: [{ id: "context-test", contextWindow: 128_000 }] });
  faux.setResponses(process.env.PI_FREEHAND_TEST_RESUME ? [
    ({ messages }) => {
      assert.ok(targetId);
      assert.ok(messages.some((msg) => msg.role === "toolResult" && msg.toolCallId === logId
        && msg.content[0]?.type === "text" && msg.content[0].text === edited(targetId)));
      return call(tool, { action: "recall", id: targetId }, "recall-first");
    },
    ({ messages }) => {
      const page = messages.find((msg) => msg.role === "toolResult" && msg.toolCallId === "recall-first");
      assert.ok(page?.role === "toolResult" && page.content[0]?.type === "text");
      assert.ok(page.content[0].text.includes("Next offset: 1999."));
      assert.ok(page.content[0].text.endsWith("a".repeat(1_999)));
      return call(tool, { action: "recall", id: targetId, offset: 1_999 }, "recall-second");
    },
    ({ messages }) => {
      const page = messages.find((msg) => msg.role === "toolResult" && msg.toolCallId === "recall-second");
      assert.ok(page?.role === "toolResult" && page.content[0]?.type === "text");
      assert.ok(page.content[0].text.includes("Next offset: 3999."));
      assert.ok(page.content[0].text.includes("\n\n🧪Original failure details"));
      return fauxAssistantMessage("RESUME_OK");
    },
  ] : [
    call("make_log", {}, logId),
    call(tool, { action: "inspect" }, "inspect-call"),
    ({ messages }) => {
      const result = messages.find((msg) => msg.role === "toolResult" && msg.toolCallId === "inspect-call");
      assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text");
      assert.ok(targetId && result.content[0].text.includes(targetId));
      return fauxAssistantMessage([
        fauxToolCall(tool, { action: "shorten", id: targetId, summary: "First draft" }, { id: "first-edit" }),
        fauxToolCall(tool, { action: "shorten", id: targetId, summary }, { id: "final-edit" }),
        fauxToolCall(tool, { action: "shorten", id: "missing-entry", summary }, { id: "invalid-edit" }),
        fauxToolCall(tool, { action: "shorten", id: targetId, summary: "   " }, { id: "blank-edit" }),
        fauxToolCall(tool, { action: "shorten", id: targetId, summary: "x".repeat(1_500) }, { id: "small-saving-edit" }),
      ], { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.find((msg) => msg.role === "toolResult" && msg.toolCallId === logId);
      assert.ok(result?.role === "toolResult" && result.content[0]?.type === "text");
      assert.equal(result.content[0].text, edited(targetId));
      assert.ok(messages.some((msg) => msg.role === "assistant"
        && msg.content.some((block) => block.type === "toolCall" && block.id === logId)));
      for (const id of ["invalid-edit", "blank-edit", "small-saving-edit"]) {
        assert.ok(messages.some((msg) => msg.role === "toolResult" && msg.toolCallId === id && msg.isError));
      }
      return fauxAssistantMessage("EDIT_OK");
    },
  ]);
  pi.registerProvider(faux.provider);
}
