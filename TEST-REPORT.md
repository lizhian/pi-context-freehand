# Live test: pi-context-freehand

In one Pi session, recall returned the same original text after shortening and again after a fresh handoff. Both recall results matched in full (header and first 2,000 characters); their payload matched the first 2,000 characters of the original tool result on disk.

## Observations, in test order

**1. First inspect** — exact text visible to the model, including the attached end-of-turn meter:

```text
[context_freehand] turn 2 | context 30,903 / 1,050,000 tokens (3%) | total in 52,216 (cached 21,248) out 102, $0.2603 | 0.2 min elapsed
Active entries (1–3 of 3, oldest first):
#1  417107b9  user  3079 chars  [T3 Code: the agent in T3 thread "f2a1191f-36c7-4161-a308-08051729d348" sent this message, not the u
#2  224d26c4  assistant  219 chars  [tool call codemode {"code":"const r=await Promise.allSettled(['README.md','index.ts','/Users/lizhia
#3  fca25553  tool codemode  39729 chars  Script completed Wall time 0.1 seconds Output: ==> text 1/3 <== # pi-context-freehand FreeHand-sty
[context_freehand] turn 2 | context 31,050 / 1,050,000 tokens (3%) | total in 52,216 (cached 21,248) out 102, $0.2603 | 0.2 min elapsed
```

**2–3. Disposable context and second inspect.** Read README.md and index.ts before the first inspect; then generated numbers 001–400, listed European zone names, and read README.md again. Second inspect listed these seven IDs, oldest first: `417107b9`, `224d26c4`, `fca25553`, `6e9f2de4`, `adc93940`, `bc72b0d9`, `a02fa6ca`. Each line gave rank, ID, role/tool, character count and a one-line preview (up to 100 source characters, whitespace folded), not the full text. The generated tool result showed 8,911 characters with its meter; its raw original had 8,777.

**4–5. Shorten.** Receipt:

```text
Edit for a02fa6ca will apply if this tool batch completes.
```

Replacement submitted: `001–400, European zones, and README.` The next inspect still listed that ID as active, showing the summary prefix and a clipped preview:

```text
#7  a02fa6ca  tool codemode  104 chars  [context_freehand summary of a02fa6ca; use recall for the original] 001–400, European zones, and REA
```

**6. Recall after shorten.** First 300 characters of the response, including its header:

```text
Original entry a02fa6ca (0–2000 of 8777). Next offset: 2000.

Script completed
Wall time 0.1 seconds
Output:

==> text 1/3 <==
001
002
003
004
005
006
007
008
009
010
011
012
013
014
015
016
017
018
019
020
021
022
023
024
025
026
027
028
029
030
031
032
033
034
035
036
037
038
039
040
041
042
043
0
```

**7. Drop current user exchange** (`417107b9`). Exact refusal:

```text
Cannot drop this entry: it is in your current turn, or removing it would leave two user or two assistant turns side by side. Use shorten, or drop the user message that starts its exchange instead.
```

**8. Inspect archived.** The last default inspect had no `Archived: N` line. With `archived=true` the result was:

```text
[context_freehand] turn 9 | context 34,154 / 1,050,000 tokens (3%) | total in 285,514 (cached 247,808) out 656, $0.4270 | 0.8 min elapsed
No archived entries.
```

**9–10. Handoff and next inspect.** Called handoff alone, without an ID. Its raw receipt (retrieved from the session log because handoff hid that turn):

```text
The context will hand off (starting fresh) if this tool batch completes.
```

The unknown-size, `handoff applied` meter was on the **handoff summary** (turn 11), not on the following inspect. That inspect had already received a new model response and reported a numeric estimate. Its own result, before its end-of-turn meter:

```text
[context_freehand] turn 12 | context 21,345 / 1,050,000 tokens (2%) | total in 375,814 (cached 316,032) out 1,471, $0.6635 | 1.4 min elapsed
Read-only in context (archive via handoff): compactionSummary (2883 chars)
Archived: 23 (inspect archived=true, then recall by id)
No editable entries.
```

**11. Recall after handoff.** Same ID, same header (`Original entry a02fa6ca (0–2000 of 8777). Next offset: 2000.`), identical page through `Pod`. No second page requested.

## Meter transcript

Every meter in order from preflight through the report-preparation calls preceding this write. Inspect emits its own meter before the attached one; both are included. Turn 10 located the session file. Turns 14–18 were report preparation. A quoting error and a comparison that initially read only the first text block were corrected before writing.

```text
[context_freehand] turn 1 | context 31,315 / 1,050,000 tokens (3%) | total in 21,332 (cached 0) out 83, $0.1740 | 0.1 min elapsed
[context_freehand] turn 2 | context 30,903 / 1,050,000 tokens (3%) | total in 52,216 (cached 21,248) out 102, $0.2603 | 0.2 min elapsed
[context_freehand] turn 2 | context 31,050 / 1,050,000 tokens (3%) | total in 52,216 (cached 21,248) out 102, $0.2603 | 0.2 min elapsed
[context_freehand] turn 3 | context 33,779 / 1,050,000 tokens (3%) | total in 83,404 (cached 51,968) out 499, $0.2922 | 0.4 min elapsed
[context_freehand] turn 4 | context 34,180 / 1,050,000 tokens (3%) | total in 117,565 (cached 83,456) out 518, $0.3270 | 0.4 min elapsed
[context_freehand] turn 4 | context 34,456 / 1,050,000 tokens (3%) | total in 117,565 (cached 83,456) out 518, $0.3270 | 0.4 min elapsed
[context_freehand] turn 5 | context ~32,511 / 1,050,000 tokens (3%) | 1 edit applied | total in 152,222 (cached 117,504) out 559, $0.3471 | 0.5 min elapsed
[context_freehand] turn 6 | context 32,267 / 1,050,000 tokens (3%) | total in 184,470 (cached 148,992) out 578, $0.3665 | 0.6 min elapsed
[context_freehand] turn 6 | context 32,674 / 1,050,000 tokens (3%) | total in 184,470 (cached 148,992) out 578, $0.3665 | 0.6 min elapsed
[context_freehand] turn 7 | context 33,462 / 1,050,000 tokens (3%) | total in 217,388 (cached 181,120) out 606, $0.3868 | 0.6 min elapsed
[context_freehand] turn 8 | context 34,071 / 1,050,000 tokens (3%) | total in 251,384 (cached 213,888) out 632, $0.4108 | 0.7 min elapsed
[context_freehand] turn 9 | context 34,154 / 1,050,000 tokens (3%) | total in 285,514 (cached 247,808) out 656, $0.4270 | 0.8 min elapsed
[context_freehand] turn 9 | context 34,194 / 1,050,000 tokens (3%) | total in 285,514 (cached 247,808) out 656, $0.4270 | 0.8 min elapsed
[context_freehand] turn 10 | context 34,582 / 1,050,000 tokens (3%) | total in 319,795 (cached 281,856) out 819, $0.4490 | 1.0 min elapsed
[context_freehand] turn 11 | context unknown until the next response / 1,050,000 tokens | handoff applied; supersedes [context_freehand] lines with a lower turn number | total in 354,488 (cached 316,032) out 1,452, $0.4921 | 1.3 min elapsed
[context_freehand] turn 12 | context 21,345 / 1,050,000 tokens (2%) | total in 375,814 (cached 316,032) out 1,471, $0.6635 | 1.4 min elapsed
[context_freehand] turn 12 | context 21,418 / 1,050,000 tokens (2%) | total in 375,814 (cached 316,032) out 1,471, $0.6635 | 1.4 min elapsed
[context_freehand] turn 13 | context 22,052 / 1,050,000 tokens (2%) | total in 397,322 (cached 337,280) out 1,499, $0.6752 | 1.4 min elapsed
[context_freehand] turn 14 | context 22,826 / 1,050,000 tokens (2%) | total in 419,910 (cached 358,656) out 1,666, $0.7001 | 1.5 min elapsed
[context_freehand] turn 15 | context 24,568 / 1,050,000 tokens (2%) | total in 442,798 (cached 381,312) out 1,835, $0.7178 | 1.6 min elapsed
[context_freehand] turn 16 | context 29,268 / 1,050,000 tokens (3%) | total in 467,742 (cached 404,224) out 1,963, $0.7484 | 1.7 min elapsed
[context_freehand] turn 17 | context 31,050 / 1,050,000 tokens (3%) | total in 497,377 (cached 429,184) out 3,311, $0.8497 | 2.3 min elapsed
[context_freehand] turn 18 | context 31,445 / 1,050,000 tokens (3%) | total in 528,475 (cached 458,624) out 3,579, $0.8854 | 2.4 min elapsed
```

## README comparison and limits

The observed inspect ordering, deferred edit receipt, summary prefix, guarded drop, bounded original recall, and fresh handoff with a superseding meter matched README.md. The timing in step 10's expectation differed from the observation, not from the README. A zero archive count was implicit in default inspect; after handoff, the nonzero count was explicit.

Not tested: successful drop, recall beyond page one, images, handoff retaining a suffix, aborts, provider compatibility or the automated suite. No source or test files changed.
