import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture.ts", import.meta.url));
const contest = fileURLToPath(new URL("./contest.ts", import.meta.url));
const bashMark = fileURLToPath(new URL("./bash-mark.ts", import.meta.url));

function runPiArgs(directory, session, prompt, extraArgs = [], firstArgs = []) {
  const agentDir = join(directory, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    compaction: { enabled: true, reserveTokens: 18_500, keepRecentTokens: 500 },
  }));
  return [
    "--agent-dir", agentDir, "--session", session, "--offline",
    "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve",
    "--no-builtin-tools", "--model", "faux/context-test", ...firstArgs, "-e", extension, "-e", fixture,
    ...extraArgs, "-p", prompt,
  ];
}

function runPi(directory, session, prompt, mode, extraArgs = [], firstArgs = []) {
  return execFileSync("pi", runPiArgs(directory, session, prompt, extraArgs, firstArgs), {
    cwd: directory,
    env: { ...process.env, PI_FREEHAND_TEST_MODE: mode },
    encoding: "utf8",
    timeout: 30_000,
  });
}

// Pi routes console.log from extension commands to stderr under -p via output-guard.
function runPiCommand(directory, session, command, mode, extraArgs = [], firstArgs = []) {
  const res = spawnSync("pi", runPiArgs(directory, session, command, extraArgs, firstArgs), {
    cwd: directory,
    env: { ...process.env, PI_FREEHAND_TEST_MODE: mode },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stderr;
}

test("Pi manages context FreeHand-style: tool-attached status, shorten, paired drop, partial/full handoff, and image recall on resume", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-"));
  const session = join(directory, "session.jsonl");
  try {
    const out = runPi(directory, session, "Run phase 1. " + "u".repeat(4_000), "edit").trim();
    assert.ok(out.startsWith("EDIT_OK "));
    const phase1Entries = readFileSync(session, "utf8").trim().split("\n").map(JSON.parse);

    // No standalone custom_message status lines (avoids consecutive user turns on Bedrock/strict providers).
    assert.equal(phase1Entries.filter((e) => e.type === "custom_message").length, 0);
    // Original non-plugin toolResult entries on disk stay clean without status suffix.
    const rawToolResults = phase1Entries.filter((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName !== "context_freehand");
    assert.ok(rawToolResults.every((e) => !JSON.stringify(e.message.content).includes("[context_freehand] turn ")));
    assert.equal(phase1Entries[phase1Entries.length - 1].message?.role, "assistant");

    // Status lines attached via context_edit on turns 1..5 (5) + 6 model edits + 2 omitted partial-handoff entries = 13.
    const edits = phase1Entries.filter((e) => e.type === "context_edit");
    assert.equal(edits.length, 13);
    const drops = edits.filter((e) => e.replacement === null);
    assert.equal(drops.length, 4);

    // Exactly 2 compactions: partial handoff (with firstKeptEntryId) + full handoff (self-retaining); threshold auto-compaction was cancelled.
    const compactions = phase1Entries.filter((e) => e.type === "compaction");
    assert.equal(compactions.length, 2);
    assert.ok(compactions[0].summary.includes("Partial checkpoint before thinking turn."));
    assert.notEqual(compactions[0].firstKeptEntryId, compactions[0].id);
    assert.ok(compactions[1].summary.includes("Goal: verify recall."));
    assert.equal(compactions[1].firstKeptEntryId, compactions[1].id);

    // /freehand status reports branch context, raw-vs-active size, and applied FreeHand actions without invoking the model.
    const status = runPiCommand(directory, session, "/freehand status", "resume");
    assert.match(status, /^\[context_freehand\] turn 8 /m);
    assert.match(status, /^Auto-compact: off \(FreeHand manages\) \| cache hit /m);
    assert.match(status, /^Active: 1 entry \(0 user, 1 assistant, 0 tool, 0 custom\) \| archived 32$/m);
    assert.match(status, /^Size: active [\d,]+ of [\d,]+ raw chars on this branch \(/m);
    assert.match(status, /^Calls: inspect 3, recall 0, shorten 10, drop 2, handoff 5 \| errors 9$/m);
    assert.match(status, /^Applied: shorten 4, drop 2 entries, handoff 2 \(1 partial, 1 full\) \| handoff skipped 0 \| Pi compactions 0$/m);
    assert.match(runPiCommand(directory, session, "/freehand bogus", "resume"), /^Usage: \/freehand \[status\]$/m);

    // Resume: recall pre-handoff text (surrogate-safe) + image, and reject dropping plain assistant reply.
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
    const status = runPiCommand(directory, session, "/freehand", "auto-compact", ["--freehand-auto-compact"]);
    assert.match(status, /^Auto-compact: on \(--freehand-auto-compact\)/m);
    assert.match(status, /^Applied: shorten 0, drop 0 entries, handoff 0 \(0 partial, 0 full\) \| handoff skipped 0 \| Pi compactions 1$/m);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the model can drop a whole obsolete exchange, rewrite freely, and list what it removed", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-tangent-"));
  const session = join(directory, "session.jsonl");
  try {
    for (const [run, prompt, first] of [
      ["1", "Keep question " + "k".repeat(300), []],
      ["1b", "Side question?", []],
      ["1c", "Next.", ["-e", bashMark]],
      ["2", "Now clean up.", []],
    ]) {
      process.env.PI_FREEHAND_TANGENT_RUN = run;
      const out = runPi(directory, session, prompt, "tangent", [], first).trim();
      if (run === "2") assert.equal(out, "TANGENT_OK");
    }
  } finally {
    delete process.env.PI_FREEHAND_TANGENT_RUN;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("drop scopes tool results by position and keeps assistant turns apart", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-edge-"));
  try {
    assert.equal(runPi(directory, join(directory, "session.jsonl"), "Run edge cases.", "edge").trim(), "EDGE_OK");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a handoff defers to an earlier extension's change this turn and keeps hook-added receipt text", () => {
  for (const kind of ["message", "edit", "compaction", "hide-message", "hook", "old-edit"]) {
    const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-contest-"));
    process.env.PI_FREEHAND_CONTEST = kind;
    try {
      const session = join(directory, "session.jsonl");
      assert.equal(runPi(directory, session, "Run contest.", "contest", [], ["-e", contest]).trim(), "CONTEST_OK", kind);
      if (["message", "edit", "compaction"].includes(kind)) {
        const status = runPiCommand(directory, session, "/freehand status", "contest", [], ["-e", contest]);
        assert.match(status, /handoff skipped 1/, kind);
      }
    } finally {
      delete process.env.PI_FREEHAND_CONTEST;
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("aborted assistant turns are excluded from inspect and alternation checks", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-context-freehand-abort-"));
  const session = join(directory, "session.jsonl");
  try {
    assert.throws(() => runPi(directory, session, "Start before abort.", "aborted-setup"), { status: 1 });
    assert.equal(runPi(directory, session, "Retry after abort.", "aborted-check").trim(), "ABORTED_CHECK_OK");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
