# pi-context-freehand

English | [简体中文](README.zh-CN.md)

FreeHand-style model-managed context for [Pi](https://pi.dev/). The task model sees its context size, session usage, and elapsed time after each tool turn, decides when to shorten, drop, or hand off earlier history, and can recall any original entry (including images) by ID.

## Install

Tested on Pi 1.7.0.

```sh
pi install git:github.com/lizhian/pi-context-freehand
```

To try it for one invocation, run `pi -e git:github.com/lizhian/pi-context-freehand`. If Pi is already running after a permanent install, run `/reload`.

## How it works

After each completed tool turn, the extension attaches a `[context_freehand]` status line (turn count along the current branch, estimated context usage, session-wide tokens and cost, and elapsed time) to that turn's final `toolResult` via a `context_edit`. That keeps raw tool outputs clean on disk and in the TUI, avoids injecting extra user-role messages on strict providers (Bedrock, Gemini, OpenAI-compatible endpoints), preserves prompt-cache prefixes across turns, and removes the status line automatically if that turn is later shortened or dropped.

Pi's threshold auto-compaction is disabled by default so the model owns routine cleanup, matching FreeHand. Overflow recovery and manual `/compact` still work; overflow recovery needs Pi's `compaction.enabled` setting to stay `true` (the default). Pass `--freehand-auto-compact` to keep Pi's threshold auto-compaction enabled.

The model manages its context through one model-only tool, `context_freehand`:

| Action | What it does |
| --- | --- |
| `inspect` | Shows the current usage line, any read-only active context (`compactionSummary`, `branchSummary`, `bashExecution`), and active editable entries (`toolResult`, `assistant`, `user`, `custom`) in chronological order (30 per page via `offset`, with a largest-entries hint on multi-page contexts). Excludes the current in-flight turn and unsent error/aborted turns. With `archived: true` it lists the entries no longer in context (dropped, or behind a handoff or `/compact`) so the model can find and `recall` them; the default view counts them. |
| `shorten` | Replaces an earlier entry with model-written text (up to 20,000 chars) prefixed with `[context_freehand summary of <id>; use recall for the original]`. The model decides what to write, including a rewrite that is not shorter. Preserves assistant `toolCall` blocks, signed/redacted `thinking` blocks, and `textSignature`s in their original order; an entry holding only those has nothing to replace. |
| `drop` | Omits an earlier entry with what must leave with it: a `user` message takes its whole exchange (up to the next user message or read-only message such as `!` bash output), an assistant tool turn takes the `toolResult` entries that directly follow it, and a plain assistant reply or `custom` message leaves alone. Refused when it touches the current turn or would leave the conversation starting with an assistant turn or with two user turns or two assistant turns side by side, which strict providers reject. |
| `handoff` | Must be the only tool call of its turn, and is not applied (the model is told to call it again) if an earlier extension already proposed a compaction, a message, or new content for that turn. Text another extension's `tool_result` hook adds to the handoff receipt, and edits other extensions make in the same turn to entries the handoff hides, are carried into the summary. Compacts earlier history into a standalone model-written summary (up to 20,000 chars) via a Pi `compaction` entry, followed by a fresh `[context_freehand]` line that supersedes those with a lower turn number. Omit `id` to start fresh (`firstKeptEntryId: null`), or pass `id` (a `user`, `assistant`, or `custom` entry that is not the first message in context) to keep that entry onward verbatim (the handoff turn itself is omitted so the summary is not duplicated). A cut at a `user` or `custom` entry yields summary + user, the same shape Pi's `/compact` produces. Earlier entries remain recallable by ID. |
| `recall` | Reads a bounded 2,000-character page of any `user`, `assistant`, `toolResult`, or `custom` entry on the active branch (including shortened, dropped, and pre-handoff ones; not summaries or `!` bash output), re-attaching original image blocks on the first page (`offset: 0`). |

Edits and handoffs apply at `turn_end` only if the tool batch completes without an abort. Beyond provider rules, nothing gates an edit on size: each edit invalidates the provider's prompt cache after the edited entry and the edit call itself stays in context, so the model is told to edit large entries and batch edits together, and the next status line shows the effect.

Known limit: unlike FreeHand, a provider rejection of an edited context is not rolled back automatically. Pi asks the provider to drop thinking blocks whose prefix changed only for Anthropic models with mid-conversation effort support and for Bedrock Claude Opus 4.7+ and 5-series models outside GovCloud. Other Claude thinking setups (other direct Anthropic models, Bedrock Claude 4.5/4.6, GovCloud) may reject a replay after an earlier entry is edited. Use `/tree` to return to a point before the edit.

Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand), which needs none of this coordination: one process, one editor of the transcript. Built on [Pi's native `context_edit`](https://docs.pi.dev/latest/session-format#contexteditentry) and `compaction` session entries instead of letting the model rewrite raw transcript JSON.

## Status command

Run `/freehand` or `/freehand status` to inspect the current session without adding anything to model context: active vs. raw branch character size (including `/compact` effects), active/archived entry counts, top 3 largest active entries, auto-compact mode, session-wide cache hit rate and spend, and branch-scoped FreeHand call/applied counts. In print mode (`-p`), the report is printed to `stderr` (under Pi's stdout guard).

## Do not combine with other context-modifying extensions

This extension assumes it is the only one rewriting context. It reads what it proposed during a turn, not the projection every other `turn_end` handler will leave behind, so two extensions editing the same entries in the same turn can overwrite each other: a `shorten` summary may be written from pre-edit text and paste over an unread correction, or carried text may include an edit that was withdrawn later in that turn. A `handoff` still backs out when another handler already proposed a compaction, a message, or new content, but if that handler also hides the handoff receipt the "call it again" notice has nowhere to go. `/freehand status` also assumes no other extension writes `replacement: null` `context_edit` entries when counting dropped entries.

Prefer running it alone. Extensions that only read the session, add unrelated tools, or edit entries in other turns are fine. If another extension rewrites the same context, expect the model to occasionally act on stale content, and check `inspect` or `recall` when that matters.

## Test

Run `npm test` with Pi 1.7.0 on your PATH. The CLI tests use Pi's scripted Faux provider and isolated session directories, with no credentials or model service required.
