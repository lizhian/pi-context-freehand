import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const original = "a".repeat(1_999) + "🧪" + "Original failure details" + "b".repeat(3_000);
const noise = "n".repeat(4_000) + "NOISE_END";
const longAssistantText = "Long explanation: " + "e".repeat(4_000);
const summary = "One test failed. See the original output for the details.";
const assistantSummary = "Explained plan before running make_log.";
const userSummary = "User asked to run phase 1.";
const handoffSummary = "Goal: verify recall.\nRecall IDs recorded for phase 2.";
const logCallId = "log-call";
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
      }
      if (entry.message.role === "toolResult") {
        if (entry.message.toolCallId === logCallId) ids.logResult = entry.id;
        if (entry.message.toolCallId === noiseCallId) ids.noiseResult = entry.id;
      }
    }
  }

  pi.on("session_start", (_event, ctx) => scan(ctx));
  pi.on("turn_end", (_event, ctx) => scan(ctx));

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

  // 20k context window makes Pi's default threshold (20k - 16,384 = 3,616 tokens) trigger easily unless cancelled.
  const faux = fauxProvider({ models: [{ id: "context-test", contextWindow: 20_000 }] });
  const mode = process.env.PI_FREEHAND_TEST_MODE ?? "edit";

  if (mode === "auto-compact") {
    faux.setResponses([
      call("make_log", {}, logCallId),
      fauxAssistantMessage("AUTO_COMPACT_SUMMARY"),
      fauxAssistantMessage("AUTO_COMPACT_OK"),
    ]);
  } else if (mode === "resume") {
    faux.setResponses([
      ({ messages }) => {
        assert.ok(ids.logResult && ids.noiseResult);
        // Active context after handoff should contain handoffSummary and not the old log/noise outputs.
        assert.ok(messages.some((m) =>
          m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "text" && b.text.includes(handoffSummary))
        ));
        assert.ok(!messages.some((m) => m.role === "toolResult" && (m.toolCallId === logCallId || m.toolCallId === noiseCallId)));
        return fauxAssistantMessage([
          fauxToolCall(tool, { action: "recall", id: ids.logResult }, { id: "recall-first" }),
          fauxToolCall(tool, { action: "recall", id: ids.noiseResult }, { id: "recall-noise" }),
        ], { stopReason: "toolUse" });
      },
      ({ messages }) => {
        const page = messages.find((m) => m.role === "toolResult" && m.toolCallId === "recall-first");
        assert.ok(page?.role === "toolResult" && page.content[0]?.type === "text");
        assert.ok(page.content[0].text.includes("Next offset: 1999."));
        assert.ok(page.content[0].text.endsWith("a".repeat(1_999)));
        const droppedPage = messages.find((m) => m.role === "toolResult" && m.toolCallId === "recall-noise");
        assert.ok(droppedPage?.role === "toolResult" && droppedPage.content[0]?.type === "text");
        assert.ok(droppedPage.content[0].text.includes("n".repeat(100)));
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
      // Turn 1: assistant with signed thinking + long text + make_log call.
      fauxAssistantMessage([
        { ...fauxThinking("Secret reasoning"), thinkingSignature: "sig-keep" },
        fauxText(longAssistantText),
        fauxToolCall("make_log", {}, { id: logCallId }),
      ], { stopReason: "toolUse" }),
      // Turn 2: verify per-turn status line was injected, then emit make_noise to drop later.
      ({ messages }) => {
        const last = messages[messages.length - 1];
        assert.ok(last?.role === "user" && Array.isArray(last.content)
          && last.content.some((b) => b.type === "text" && b.text.startsWith("[context_freehand] turn 1 |")));
        return call("make_noise", {}, noiseCallId);
      },
      // Turn 3: assistant whose ONLY large content is signed thinking (cannot be shortened, protects Anthropic thinking).
      fauxAssistantMessage([
        { ...fauxThinking("t".repeat(5_000)), thinkingSignature: "sig-only" },
        fauxToolCall("ping", {}, { id: thinkingCallId }),
      ], { stopReason: "toolUse" }),
      // Turn 4: inspect — verify threshold auto-compaction did NOT fire even though context > 3,616 tokens.
      ({ messages }) => {
        assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === logCallId));
        return call(tool, { action: "inspect" }, "inspect-call");
      },
      // Turn 5: batch of shorten (toolResult + assistant), drop + conflicting shorten on noise, and error cases.
      ({ messages }) => {
        const inspect = messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect-call");
        assert.ok(inspect?.role === "toolResult" && inspect.content[0]?.type === "text");
        assert.ok(ids.logResult && inspect.content[0].text.includes(ids.logResult));
        assert.ok(ids.logAssistant && inspect.content[0].text.includes(ids.logAssistant));
        assert.ok(!inspect.content[0].text.includes("custom"));
        return fauxAssistantMessage([
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary: "First draft" }, { id: "first-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary }, { id: "final-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logAssistant, summary: assistantSummary }, { id: "assistant-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.user, summary: userSummary }, { id: "user-edit" }),
          fauxToolCall(tool, { action: "drop", id: ids.noiseResult }, { id: "drop-noise" }),
          fauxToolCall(tool, { action: "shorten", id: ids.noiseResult, summary: "Should lose to drop" }, { id: "conflict-noise" }),
          fauxToolCall(tool, { action: "shorten", id: ids.thinkingAssistant, summary: "No text to shorten" }, { id: "signed-thinking-edit" }),
          fauxToolCall(tool, { action: "drop", id: ids.user }, { id: "drop-user" }),
          fauxToolCall(tool, { action: "shorten", id: "missing-entry", summary }, { id: "invalid-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary: "   " }, { id: "blank-edit" }),
          fauxToolCall(tool, { action: "shorten", id: ids.logResult, summary: "x".repeat(1_500) }, { id: "small-saving-edit" }),
        ], { stopReason: "toolUse" });
      },
      // Turn 6: verify shorten, signed thinking + toolCall preservation, atomic paired drop, and errors; then handoff.
      ({ messages }) => {
        const logRes = messages.find((m) => m.role === "toolResult" && m.toolCallId === logCallId);
        assert.ok(logRes?.role === "toolResult" && logRes.content[0]?.type === "text");
        assert.equal(logRes.content[0].text, edited(ids.logResult, summary));

        const logAsst = messages.find((m) => m.role === "assistant"
          && m.content.some((b) => b.type === "toolCall" && b.id === logCallId));
        assert.ok(logAsst?.role === "assistant");
        assert.ok(logAsst.content.some((b) => b.type === "thinking" && b.thinkingSignature === "sig-keep"));
        assert.ok(logAsst.content.some((b) => b.type === "text" && b.text === edited(ids.logAssistant, assistantSummary)));

        const userMsg = messages.find((m) => m.role === "user" && m.content === edited(ids.user, userSummary));
        assert.ok(userMsg, "expected shortened user message");
        const last = messages[messages.length - 1];
        assert.ok(last?.role === "user" && Array.isArray(last.content)
          && last.content.some((b) => b.type === "text" && b.text.includes("5 edits applied")));

        // Both assistant and toolResult of make_noise must be omitted (drop wins atomically over shorten).
        assert.ok(!messages.some((m) => m.role === "toolResult" && m.toolCallId === noiseCallId));
        assert.ok(!messages.some((m) => m.role === "assistant"
          && m.content.some((b) => b.type === "toolCall" && b.id === noiseCallId)));

        for (const id of ["signed-thinking-edit", "drop-user", "invalid-edit", "blank-edit", "small-saving-edit"]) {
          assert.ok(messages.some((m) => m.role === "toolResult" && m.toolCallId === id && m.isError), `expected error for ${id}`);
        }
        return call(tool, { action: "handoff", summary: handoffSummary }, "handoff-call");
      },
      // Turn 7: verify fresh context after handoff contains only the handoff summary (besides system).
      ({ messages }) => {
        const nonSystem = messages.filter((m) => m.role !== "system");
        assert.equal(nonSystem.length, 1);
        assert.equal(nonSystem[0]?.role, "user");
        assert.ok(Array.isArray(nonSystem[0].content)
          && nonSystem[0].content.some((b) => b.type === "text" && b.text.includes(handoffSummary)));
        return fauxAssistantMessage("EDIT_OK");
      },
    ]);
  }
  pi.registerProvider(faux.provider);
}
