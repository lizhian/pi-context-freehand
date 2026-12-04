import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Pi shortens tool output, persists one edit, and recalls the original on resume", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-"));
  const session = join(directory, "session.jsonl");
  const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
  const fixture = fileURLToPath(new URL("./fixture.ts", import.meta.url));
  const args = [
    "--agent-dir", join(directory, "agent"), "--session", session, "--offline",
    "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve",
    "--no-builtin-tools", "--model", "faux/context-test", "-e", extension, "-e", fixture, "-p",
  ];
  const run = (prompt, resume) => execFileSync("pi", [...args, prompt], {
    cwd: directory,
    env: { ...process.env, PI_FREEHAND_TEST_RESUME: resume },
    encoding: "utf8",
    timeout: 30_000,
  });

  try {
    assert.equal(run("Use the log fixture.", "").trim(), "EDIT_OK");
    assert.equal(run("Recall the log fixture.", "1").trim(), "RESUME_OK");
    const entries = readFileSync(session, "utf8").trim().split("\n").map(JSON.parse);
    const edits = entries.filter(({ type }) => type === "context_edit");
    assert.equal(edits.length, 1);
    const original = entries.find(({ id }) => id === edits[0].targetId);
    assert.equal(original.message.toolCallId, "log-call");
    assert.equal(original.message.content[0].text, "a".repeat(1_999) + "🧪Original failure details" + "b".repeat(3_000));
    assert.equal(
      edits[0].replacement.content[0].text,
      `[context_freehand summary of ${original.id}; use recall for the original]\nOne test failed. See the original output for the details.`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
