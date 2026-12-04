# pi-context-freehand

FreeHand-style model-managed context for [Pi](https://pi.dev/). The task model sees its context size, session usage, and elapsed time after each tool turn, decides when to shorten, drop, or hand off earlier history, and can recall any original entry (including images) by ID.

## Install

Tested on Pi 1.7.0.

```sh
pi install git:github.com/lizhian/pi-context-freehand
```

To try it for one invocation, run `pi -e git:github.com/lizhian/pi-context-freehand`. If Pi is already running after a permanent install, run `/reload`.

## How it works

After each completed tool turn, the extension attaches a `[context_freehand]` status line (turn count, estimated context usage, cumulative session tokens and cost, and elapsed time) to that turn's final `toolResult` via a `context_edit`. That keeps raw tool outputs clean on disk and in the TUI, avoids injecting extra user-role messages on strict providers (Bedrock, Gemini, OpenAI-compatible endpoints), preserves prompt-cache prefixes across turns, and removes the status line automatically if that turn is later shortened or dropped.

Pi's threshold auto-compaction is disabled by default so the model owns routine cleanup, matching FreeHand. Overflow recovery and manual `/compact` still work. Pass `--freehand-auto-compact` to keep Pi's threshold auto-compaction enabled.

The model manages its context through one model-only tool, `context_freehand`:

| Action | What it does |
| --- | --- |
| `inspect` | Shows the current usage line, any read-only active context (`compactionSummary`, `branchSummary`, `bashExecution`), and active editable entries (`toolResult`, `assistant`, `user`, `custom`) in chronological order (30 per page via `offset`, with a largest-entries hint on multi-page contexts). Excludes the current in-flight turn and unsent error/aborted turns. |
| `shorten` | Replaces an earlier entry with a model-written summary (up to 2,000 chars) prefixed with `[context_freehand summary of <id>; use recall for the original]`. Preserves assistant `toolCall` blocks, signed/redacted `thinking` blocks, and `textSignature`s in their original order. Must save at least 2,000 characters, counting the summary twice because it also stays in the `shorten` call. |
| `drop` | Omits an earlier assistant tool turn together with all of its paired `toolResult` entries (or a `custom` message) when dropping saves at least 2,000 characters and preserves user/assistant alternation. Entries that would leave adjacent user turns (such as `user` messages or plain assistant replies) can only be shortened. |
| `handoff` | Compacts earlier history into a standalone model-written summary (up to 20,000 chars) via a Pi `compaction` entry. Omit `id` to start fresh (`firstKeptEntryId: null`), or pass `id` (a `user`, `assistant`, or `custom` entry after the first active entry) to keep that entry onward verbatim (omitting a standalone partial-handoff turn so the summary is not duplicated). Earlier entries remain recallable by ID. |
| `recall` | Reads a bounded 2,000-character page of any original entry on the active branch (including shortened, dropped, and pre-handoff entries), re-attaching original image blocks on the first page (`offset: 0`). |

Edits and handoffs apply at `turn_end` only if the tool batch completes. Each edit invalidates the provider's prompt cache after the edited entry, so the model is told to edit large entries and batch edits together.

Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand). Built on [Pi's native `context_edit`](https://docs.pi.dev/latest/session-format#contexteditentry) and `compaction` session entries instead of letting the model rewrite raw transcript JSON.

## Test

Run `npm test` with Pi 1.7.0 on your PATH. The CLI tests use Pi's scripted Faux provider and isolated session directories, with no credentials or model service required.
