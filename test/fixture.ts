import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const original = "a".repeat(1_999) + "🧪" + "Original failure details" + "b".repeat(3_000);
const noise = "n".repeat(4_000) + "NOISE_END";
const longAssistantText = "Long explanation: " + "e".repeat(4_000);
const longFinalReply = "EDIT_OK " + "p".repeat(3_000);
const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const summary = "One test failed. See the original output for the details.";
const assistantSummary = "Explained plan before running make_log.";
const userSummary = "User asked to run phase 1.";
const imageSummary = "Dashboard screenshot showed no errors.";
const partialHandoffSummary = "Partial checkpoint before thinking turn.";
const handoffSummary = "Goal: verify recall.\nRecall IDs recorded for phase 2.";
const logCallId = "log-call";
const imageCallId = "image-call";
const noiseCallId = "noise-call";
const thinkingCallId = "thinking-call";
const tool = "context_freehand";

const edited = (id: string, text: string) => `[context_freehand summary of ${id}; use recall for the original]\n${text}`;

function call(name: string, args: Parameters<typeof fauxToolCall>[1], id: string) {
  return fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
}

export default function (pi: ExtensionAPI) {
  const ids: Record<string, string> = {};

  function scan(ctx: { sessionManager: { getBranch: () => ReturnType<Parameters<Parameters<ExtensionAPI["on"]>[1]>[1]["sessionManager"]["getBranch"]> } }) {
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "message") continue;
      if (entry.message.role === "user" && !ids.user) ids.user = entry.id;
      if (entry.message.role === "assistant") {
        if (entry.message.content.some((b) => b.type === "toolCall" && b.id === logCallId)) ids.logAssistant = entry.id;
        if (entry.message.content.some((b) => b.type === "toolCall" && b.id === noiseCallId)) ids.noiseAssistant = entry.id;
        if (entry.message.content.some((b) => b.type === "toolCall" && b.id === thinkingCallId)) ids.thinkingAssistant = entry.id;
        if (entry.message.content.some((b) => b.type === "toolCall" && b.id === "inspect-call")) ids.inspectAssistant = entry.id;
        if (entry.message.content.some((b) => b.type === "text" && b.text.startsWith("EDIT_OK "))) ids.plainAssistant = entry.id;
        if (entry.message.stopReason === "aborted") ids.abortedAssistant = entry.id;
      }
      if (entry.message.role === "toolResult") {
        if (entry.message.toolCallId === logCallId) ids.logResult = entry.id;
        if (entry.message.toolCallId === imageCallId) ids.imageResult = entry.id;
        if (entry.message.toolCallId === noiseCallId) ids.noiseResult = entry.id;
      }
    }
  }

  pi.on("session_start", (_event, ctx) => scan(ctx));
  pi.on("turn_end", (_event, ctx) => scan(ctx));
  // Replace sentinel "__SELF__" with the already-persisted current turn assistant ID to verify execute() rejects busy entries.
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === tool && event.input && typeof event.input === "object" && (event.input as { id?: unknown }).id === "__SELF__") {
      const lastAssistant = ctx.sessionManager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
      if (lastAssistant) (event.input as { id: string }).id = lastAssistant.id;
    }
  });

  pi.registerTool({
    name: "make_log",
    label: "Make log",
    description: "Return the log fixture.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: original }], details: undefined };
    },
  });
  pi.registerTool({
    name: "make_image",
    label: "Make image",
    description: "Return an image fixture.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [
          { type: "text", text: "Dashboard screenshot" },
          { type: "image", data: tinyPngBase64, mimeType: "image/png" },
        ],
        details: undefined,
      };
    },
  });
  pi.registerTool({
    name: "make_noise",
    label: "Make noise",
    description: "Return a noisy output to drop.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: noise }], details: undefined };
    },
  });
  pi.registerTool({
    name: "ping",
    label: "Ping",
    description: "Return ok.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "ok" }], details: undefined };
    },
  });

  // 20k context window makes Pi's threshold (20k - 18,500 = 1,500 tokens) trigger easily unless cancelled.
  const faux = fauxProvider({ models: [{ id: "context-test", contextWindow: 20_000, input: ["text", "image"] }] });
  const mode = process.env.PI_FREEHAND_TEST_MODE ?? "edit";

  if (mode === "auto-compact") {
    faux.setResponses([
      call("make_log", {}, logCallId),
      fauxAssistantMessage("AUTO_COMPACT_SUMMARY"),
      fauxAssistantMessage("AUTO_COMPACT_OK"),
    ]);
  } else if (mode === "aborted-setup") {
    faux.setResponses([
      call("make_log", {}, logCallId),
      fauxAssistantMessage("Aborted partial " + "x".repeat(3_000), { stopReason: "aborted" }),
    ]);
  } else if (mode === "aborted-check") {
    faux.setResponses([
      () => {
        assert.ok(ids.logResult && ids.abortedAssistant);
        return fauxAssistantMessage([
          fauxToolCall(tool, { action: "inspect" }, { id: "inspect-aborted" }),
          fauxToolCall(tool, { action: "shorten", id: ids.abortedAssistant, summary: "Should fail" }, { id: "shorten-aborted" }),
          // Because abortedAssistant is skipped on the wire, dropping logResult would join user_1 and user_2.
          fauxToolCall(tool, { action: "drop", id: ids.logResult }, { id: "drop-before-aborted" }),
        ], { stopReason: "toolUse" });
      },
      ({ messages }) => {
        const inspect = messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect-aborted");
        assert.ok(inspect?.role === "toolResult" && inspect.content[0]?.type === "text");
        assert.ok(!inspect.content[0].text.includes(ids.abortedAssistant), "inspect must skip aborted assistant");
        assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === "shorten-aborted" && m.isError));
        assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === "drop-before-aborted" && m.isError));
        return fauxAssistantMessage("ABORTED_CHECK_OK");
      },
    ]);
  } else if (mode === "resume") {
    faux.setResponses([
      ({ messages }) => {
        assert.ok(ids.logResult && ids.noiseResult && ids.imageResult && ids.plainAssistant);
        // Active context after full handoff should contain handoffSummary + plainAssistant + resume prompt, not old log/noise.
        assert.ok(messages.some((m) =>
          m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "text" && b.text.includes(handoffSummary))
        ));
        assert.ok(!messages.some((m) => m.role === "toolResult" && (m.toolCallId === logCallId || m.toolCallId === noiseCallId)));
        return fauxAssistantMessage([
          fauxToolCall(tool, { action: "inspect" }, { id: "inspect-resume" }),
          fauxToolCall(tool, { action: "recall", id: ids.logResult }, { id: "recall-first" }),
          fauxToolCall(tool, { action: "recall", id: ids.noiseResult }, { id: "recall-noise" }),
          fauxToolCall(tool, { action: "recall", id: ids.imageResult }, { id: "recall-image" }),
          // Plain assistant reply sits between compactionSummary (user-like) and Resume prompt (user): drop must be rejected.
          fauxToolCall(tool, { action: "drop", id: ids.plainAssistant }, { id: "drop-plain-assistant" }),
        ], { stopReason: "toolUse" });
      },
      ({ messages }) => {
        const inspect = messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect-resume");
        assert.ok(inspect?.role === "toolResult" && inspect.content[0]?.type === "text");
        assert.ok(inspect.content[0].text.includes("Read-only in context (archive via handoff): compactionSummary"));

        const page = messages.find((m) => m.role === "toolResult" && m.toolCallId === "recall-first");
        assert.ok(page?.role === "toolResult" && page.content[0]?.type === "text");
        assert.ok(page.content[0].text.includes("Next offset: 1999."));
        assert.ok(page.content[0].text.endsWith("a".repeat(1_999)));
        assert.ok(!page.content[0].text.includes("[context_freehand]"));

        const droppedPage = messages.find((m) => m.role === "toolResult" && m.toolCallId === "recall-noise");
        assert.ok(droppedPage?.role === "toolResult" && droppedPage.content[0]?.type === "text");
        assert.ok(droppedPage.content[0].text.includes("n".repeat(100)));

        const imagePage = messages.find((m) => m.role === "toolResult" && m.toolCallId === "recall-image");
        assert.ok(imagePage?.role === "toolResult" && imagePage.content[0]?.type === "text");
        assert.ok(imagePage.content[0].text.includes("1 image attached"));
        assert.ok(imagePage.content.some((b) => b.type === "image" && b.data === tinyPngBase64 && b.mimeType === "image/png"));

        assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === "drop-plain-assistant" && m.isError));
        return call(tool, { action: "recall", id: ids.logResult, offset: 1_999 }, "recall-second");
      },
      ({ messages }) => {
        const page = messages.find((m) => m.role === "toolResult" && m.toolCallId === "recall-second");
        assert.ok(page?.role === "toolResult" && page.content[0]?.type === "text");
        assert.ok(page.content[0].text.includes("Next offset: 3999."));
        assert.ok(page.content[0].text.includes("\n\n🧪Original failure details"));
        return fauxAssistantMessage("RESUME_OK");
      },
    ]);
  } else {
    faux.setResponses([
      // Turn 1: assistant with interleaved signed thinking + signed text blocks + make_log and make_image calls.
      fauxAssistantMessage([
        { ...fauxThinking("Secret reasoning 1"), thinkingSignature: "sig-keep-1" },
        { ...fauxText(longAssistantText), textSignature: "sig-text-1" },
        { ...fauxThinking("Secret reasoning 2"), thinkingSignature: "sig-keep-2" },
        { ...fauxText("Trailing note"), textSignature: "sig-text-2" },
        fauxToolCall("make_log", {}, { id: logCallId }),
        fauxToolCall("make_image", {}, { id: imageCallId }),
      ], { stopReason: "toolUse" }),
      // Turn 2: verify per-turn status line was attached to the last toolResult (not a separate user message) with elapsed time.
      ({ messages }) => {
        const last = messages[messages.length - 1];
        assert.equal(last?.role, "toolResult");
        assert.equal(last.toolCallId, imageCallId);
        assert.ok(last.content.some((b) => b.type === "text" && b.text.startsWith("[context_freehand] turn 1 |") && b.text.includes("min elapsed")));
        return call("make_noise", {}, noiseCallId);
      },
      // Turn 3: assistant whose ONLY large content is signed thinking (cannot be shortened, protects Anthropic thinking).
      fauxAssistantMessage([
        { ...fauxThinking("t".repeat(5_000)), thinkingSignature: "sig-only" },
        fauxToolCall("ping", {}, { id: thinkingCallId }),
      ], { stopReason: "toolUse" }),
      // Turn 4: inspect (with long text on its own assistant turn, which inspect must NOT list) + paginated inspect offset.
      ({ messages }) => {
        assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === logCallId));
        return fauxAssistantMessage([
          fauxText("In-flight analysis " + "i".repeat(3_000)),
          fauxToolCall(tool, { action: "inspect" }, { id: "inspect-call" }),
          fauxToolCall(tool, { action: "inspect", offset: 2 }, { id: "inspect-page" }),
        ], { stopReason: "toolUse" });
      },
      // Turn 5: verify chronological inspect + offset excluded in-flight Turn 4, then batch shorten/drop + error cases.
      ({ messages }) => {
        const inspect = messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect-call");
        assert.ok(inspect?.role === "toolResult" && inspect.content[0]?.type === "text");
        const text = inspect.content[0].text;
        assert.ok(ids.user && ids.logAssistant && ids.logResult && ids.imageResult && ids.noiseResult && ids.inspectAssistant);
        assert.ok(text.includes("oldest first"));
        assert.ok(text.indexOf(ids.user) < text.indexOf(ids.logAssistant));
        assert.ok(text.indexOf(ids.logAssistant) < text.indexOf(ids.logResult));
        assert.ok(text.indexOf(ids.logResult) < text.indexOf(ids.noiseResult));
        assert.ok(!text.includes(ids.inspectAssistant), "inspect must exclude in-flight turn assistant");

        const inspectPage = messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect-page");
        assert.ok(inspectPage?.role === "toolResult" && inspectPage.content[0]?.type === "text");
        assert.ok(inspectPage.content[0].text.includes("Active entries (3–"));
        assert.ok(inspectPage.content[0].text.includes(`#3  ${ids.logResult}`));
        assert.ok(!inspectPage.content[0].text.includes(`#1  ${ids.user}`));

        return fauxAssistantMessage([
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary: "First draft" }, { id: "first-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary }, { id: "final-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.imageResult, summary: imageSummary }, { id: "image-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logAssistant, summary: assistantSummary }, { id: "assistant-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.user, summary: userSummary }, { id: "user-edit" }),
          fauxToolCall(tool, { action: "drop", id: ids.noiseResult }, { id: "drop-noise" }),
          fauxToolCall(tool, { action: "shorten", id: ids.noiseResult, summary: "Should lose to drop" }, { id: "conflict-noise" }),
          fauxToolCall(tool, { action: "shorten", id: "__SELF__", summary: "Cannot edit in-flight turn" }, { id: "self-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.thinkingAssistant, summary: "No text to shorten" }, { id: "signed-thinking-edit" }),
          fauxToolCall(tool, { action: "drop", id: ids.user }, { id: "drop-user" }),
          fauxToolCall(tool, { action: "shorten", id: "missing-entry", summary }, { id: "invalid-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary: "   " }, { id: "blank-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary: "x".repeat(1_500) }, { id: "small-saving-edit" }),
          fauxToolCall(tool, { action: "inspect", offset: 999 }, { id: "bad-inspect-offset" }),
          fauxToolCall(tool, { action: "handoff", id: ids.logResult, summary: "Bad cut on toolResult" }, { id: "handoff-tool-cut" }),
          fauxToolCall(tool, { action: "handoff", id: ids.user, summary: "Bad cut on first entry" }, { id: "handoff-first-cut" }),
        ], { stopReason: "toolUse" });
      },
      // Turn 6: verify shorten, signed thinking + textSignature preservation, image removal, atomic paired drop, errors; then partial handoff.
      ({ messages }) => {
        const logRes = messages.find((m) => m.role === "toolResult" && m.toolCallId === logCallId);
        assert.ok(logRes?.role === "toolResult" && logRes.content[0]?.type === "text");
        assert.equal(logRes.content[0].text, edited(ids.logResult, summary));

        const imageRes = messages.find((m) => m.role === "toolResult" && m.toolCallId === imageCallId);
        assert.ok(imageRes?.role === "toolResult" && imageRes.content[0]?.type === "text");
        assert.equal(imageRes.content[0].text, edited(ids.imageResult, imageSummary));
        assert.ok(!imageRes.content.some((b) => b.type === "image"), "shortened image result should drop image block");

        const logAsst = messages.find((m) => m.role === "assistant"
          && m.content.some((b) => b.type === "toolCall" && b.id === logCallId));
        assert.ok(logAsst?.role === "assistant");
        // Interleaved block order must be preserved in place: thinking-1, text-1, thinking-2, text-2, toolCalls.
        assert.equal(logAsst.content.length, 6);
        assert.ok(logAsst.content[0]?.type === "thinking" && logAsst.content[0].thinkingSignature === "sig-keep-1");
        assert.ok(logAsst.content[1]?.type === "text" && logAsst.content[1].text === edited(ids.logAssistant, assistantSummary) && logAsst.content[1].textSignature === "sig-text-1");
        assert.ok(logAsst.content[2]?.type === "thinking" && logAsst.content[2].thinkingSignature === "sig-keep-2");
        assert.ok(logAsst.content[3]?.type === "text" && logAsst.content[3].text === "" && logAsst.content[3].textSignature === "sig-text-2");
        assert.ok(logAsst.content[4]?.type === "toolCall" && logAsst.content[4].id === logCallId);
        assert.ok(logAsst.content[5]?.type === "toolCall" && logAsst.content[5].id === imageCallId);

        const userMsg = messages.find((m) => m.role === "user" && m.content === edited(ids.user, userSummary));
        assert.ok(userMsg, "expected shortened user message");

        const last = messages[messages.length - 1];
        assert.equal(last?.role, "toolResult");
        assert.ok(last.content.some((b) => b.type === "text" && b.text.includes("6 edits applied")));

        // Both assistant and toolResult of make_noise must be omitted (and no orphaned status line left behind).
        assert.ok(!messages.some((m) => m.role === "toolResult" && m.toolCallId === noiseCallId));
        assert.ok(!messages.some((m) => m.role === "assistant"
          && m.content.some((b) => b.type === "toolCall" && b.id === noiseCallId)));

        for (const id of [
          "self-edit", "signed-thinking-edit", "drop-user", "invalid-edit",
          "blank-edit", "small-saving-edit", "bad-inspect-offset",
          "handoff-tool-cut", "handoff-first-cut",
        ]) {
          assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === id && m.isError), `expected error for ${id}`);
        }
        return call(tool, { action: "handoff", id: ids.thinkingAssistant, summary: partialHandoffSummary }, "partial-handoff-call");
      },
      // Turn 7: verify partial handoff kept thinkingAssistant onward, omitted its own handoff turn (no duplicate summary); then full handoff.
      ({ messages }) => {
        const nonSystem = messages.filter((m) => m.role !== "system");
        assert.equal(nonSystem[0]?.role, "user");
        assert.ok(Array.isArray(nonSystem[0].content)
          && nonSystem[0].content.some((b) => b.type === "text" && b.text.includes(partialHandoffSummary)));
        assert.equal(nonSystem[1]?.role, "assistant");
        assert.ok(nonSystem[1].content.some((b) => b.type === "toolCall" && b.id === thinkingCallId));
        assert.ok(!nonSystem.some((m) => m.role === "toolResult" && m.toolCallId === logCallId));
        assert.ok(!nonSystem.some((m) => m.role === "toolResult" && m.toolCallId === "partial-handoff-call"));
        assert.ok(!nonSystem.some((m) => m.role === "assistant"
          && m.content.some((b) => b.type === "toolCall" && b.id === "partial-handoff-call")));
        assert.equal(JSON.stringify(nonSystem).split(partialHandoffSummary).length - 1, 1, "partial handoff summary must not appear twice");
        return call(tool, { action: "handoff", summary: handoffSummary }, "handoff-call");
      },
      // Turn 8: verify fresh context after full handoff contains only the handoff summary (besides system).
      ({ messages }) => {
        const nonSystem = messages.filter((m) => m.role !== "system");
        assert.equal(nonSystem.length, 1);
        assert.equal(nonSystem[0]?.role, "user");
        assert.ok(Array.isArray(nonSystem[0].content)
          && nonSystem[0].content.some((b) => b.type === "text" && b.text.includes(handoffSummary)));
        return fauxAssistantMessage(longFinalReply);
      },
    ]);
  }
  pi.registerProvider(faux.provider);
}
