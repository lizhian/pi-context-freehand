import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture.ts", import.meta.url));

function runPi(directory, session, prompt, mode, extraArgs = []) {
  const agentDir = join(directory, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    compaction: { enabled: true, reserveTokens: 18_000, keepRecentTokens: 500 },
  }));
  const args = [
    "--agent-dir", agentDir, "--session", session, "--offline",
    "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve",
    "--no-builtin-tools", "--model", "faux/context-test", "-e", extension, "-e", fixture,
    ...extraArgs, "-p", prompt,
  ];
  return execFileSync("pi", args, {
    cwd: directory,
    env: { ...process.env, PI_FREEHAND_TEST_MODE: mode },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("Pi manages context FreeHand-style: status lines, shorten, paired drop, handoff, and recall on resume", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-"));
  const session = join(directory, "session.jsonl");
  try {
    assert.equal(runPi(directory, session, "Run phase 1. " + "u".repeat(4_000), "edit").trim(), "EDIT_OK");
    const phase1Entries = readFileSync(session, "utf8").trim().split("\n").map(JSON.parse);

    // Status lines persisted with display:false after tool turns, and NOT after final assistant reply.
    const statuses = phase1Entries.filter((e) => e.type === "custom_message" && e.customType === "context_freehand");
    assert.ok(statuses.length >= 4);
    assert.ok(statuses.every((e) => e.display === false && e.content.startsWith("[context_freehand] turn ")));
    assert.equal(phase1Entries[phase1Entries.length - 1].message?.role, "assistant");

    // 5 edits: logResult shorten, logAssistant shorten, user shorten, 2 noise paired drops (assistant + toolResult).
    const edits = phase1Entries.filter((e) => e.type === "context_edit");
    assert.equal(edits.length, 5);
    const drops = edits.filter((e) => e.replacement === null);
    assert.equal(drops.length, 2);

    // Exactly 1 compaction from handoff (threshold auto-compaction was cancelled).
    const compactions = phase1Entries.filter((e) => e.type === "compaction");
    assert.equal(compactions.length, 1);
    assert.ok(compactions[0].summary.includes("Goal: verify recall."));

    // Resume and recall pre-handoff shortened and dropped entries.
    assert.equal(runPi(directory, session, "Resume phase 2.", "resume").trim(), "RESUME_OK");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--freehand-auto-compact re-enables Pi threshold auto-compaction", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-ac-"));
  const session = join(directory, "session.jsonl");
  try {
    assert.equal(runPi(directory, session, "Fill context.", "auto-compact", ["--freehand-auto-compact"]).trim(), "AUTO_COMPACT_OK");
    const entries = readFileSync(session, "utf8").trim().split("\n").map(JSON.parse);
    const compaction = entries.find((e) => e.type === "compaction");
    assert.ok(compaction, "expected threshold auto-compaction when flag is enabled");
    assert.ok(compaction.summary.includes("AUTO_COMPACT_SUMMARY"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
