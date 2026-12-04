# pi-context-freehand

Let the task model decide when to shorten old tool output in [Pi](https://pi.dev/). The model writes the summary. Pi stores the edit in its session history and uses the summary in future requests. The original output stays available to recall.

## Install

Tested on Pi 1.7.0.

```sh
pi install git:github.com/lizhian/pi-context-freehand
```

To try it for one invocation, run `pi -e git:github.com/lizhian/pi-context-freehand`. If Pi is already running after a permanent install, run `/reload`.

## Use

The model can call `context_freehand` as the task progresses. You can also ask it to shorten test logs once it has extracted the failures and reproduction steps.

| Action | What it does |
| --- | --- |
| `inspect` | Shows the estimated context usage and IDs of up to eight large text tool results in the active context. |
| `shorten` | Takes an ID and a shorter, model-written summary. Pi appends the edit after the tool batch and preserves the original tool call/result pairing. The replacement starts with a `[context_freehand summary of <id>]` marker. The edit must save at least 2,000 characters, counting the summary twice because it also stays in the `shorten` call. If two calls from this extension target the same ID in one batch, the last valid one wins. If the batch is aborted, the edit is not applied. |
| `recall` | Reads a bounded page of the original recorded output on the active branch, including entries older than Pi's latest compaction. Use the returned offset for the next page. Recalled pages can be shortened later like any other output. |

Only previous text-only tool results are eligible for edits. Each edit invalidates the provider's prompt cache after the edited entry, so the model is told to shorten only large outputs. Pi's built-in compaction remains configured as usual. The extension uses Pi's session store and the current task model.

Inspired by [Microsoft FreeHand](https://github.com/microsoft/FreeHand). The extension uses [Pi's native context edits](https://docs.pi.dev/latest/session-format#contexteditentry).

## Test

Run `npm test` with Pi 1.7.0 on your PATH. The CLI test uses a scripted provider and an isolated session directory, with no credentials or model service required.
