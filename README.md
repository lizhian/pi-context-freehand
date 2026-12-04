# pi-context-freehand

FreeHand-style model-managed context for [Pi](https://pi.dev/). The task model sees its context size and session usage after each tool turn, decides when to shorten, drop, or hand off earlier history, and can recall any original entry by ID.

## Install

Tested on Pi 1.7.0.

```sh
pi install git:github.com/lizhian/pi-context-freehand
```

To try it for one invocation, run `pi -e git:github.com/lizhian/pi-context-freehand`. If Pi is already running after a permanent install, run `/reload`.

## How it works

After each completed tool turn, the extension appends a hidden (`display: false`) `[context_freehand]` status line reporting turn count, estimated context usage, and cumulative tokens and cost. Persisting it in the session keeps provider prompt-cache prefixes intact across turns.

Pi's threshold auto-compaction is disabled by default so the model owns routine cleanup, matching FreeHand. Overflow recovery and manual `/compact` still work. Pass `--freehand-auto-compact` to keep Pi's threshold auto-compaction enabled.

The model manages its context through one model-only tool, `context_freehand`:

| Action | What it does |
| --- | --- |
| `inspect` | Shows the current usage line and IDs of up to 10 largest editable entries in the active context (`toolResult`, `assistant`, `user`, and `custom` messages). |
| `shorten` | Replaces an earlier entry with a model-written summary (up to 2,000 chars) prefixed with `[context_freehand summary of <id>; use recall for the original]`. Preserves assistant `toolCall` blocks and signed/redacted `thinking` blocks. Must save at least 2,000 characters, counting the summary twice because it also stays in the `shorten` call. |
| `drop` | Omits an earlier assistant turn together with all of its paired `toolResult` entries (or a `custom` message) when dropping saves at least 2,000 characters. User messages can only be shortened. |
| `handoff` | Starts a fresh context from a standalone model-written summary (up to 20,000 chars) via a Pi `compaction` entry (`firstKeptEntryId: null`). Call it by itself; earlier entries stay on disk and remain recallable by ID. |
| `recall` | Reads a bounded 2,000-character page of any original entry on the active branch, including shortened, dropped, and pre-handoff entries. |

Edits and handoffs apply at `turn_end` only if the tool batch completes. Each edit invalidates the provider's prompt cache after the edited entry, so the model is told to edit large entries and batch edits together.

Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand). Built on [Pi's native `context_edit`](https://docs.pi.dev/latest/session-format#contexteditentry) and `compaction` session entries instead of letting the model rewrite raw transcript JSON.

## Test

Run `npm test` with Pi 1.7.0 on your PATH. The CLI tests use Pi's scripted Faux provider and isolated session directories, with no credentials or model service required.
