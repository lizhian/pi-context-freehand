import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Records a ! bash message and then an assistant reply right after it, as a session can hold.
export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const manager = ctx.sessionManager as unknown as { appendMessage(m: unknown): void };
    const last = ctx.sessionManager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
    if (last?.type !== "message") throw new Error("bash-mark needs an earlier assistant message");
    manager.appendMessage({ role: "bashExecution", command: "echo BASH_MARK", output: "BASH_MARK", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now() });
    manager.appendMessage({ ...last.message, content: [{ type: "text", text: "After bash." }], timestamp: Date.now() });
  });
}
