# pi-context-freehand

[English](README.md) | 简体中文

为 [Pi](https://pi.dev/) 提供 FreeHand 风格的模型自主上下文管理。任务模型会在每个工具回合后看到当前上下文大小、会话用量与已运行时长，自行决定何时改写（shorten）、删除（drop）或交接（handoff）早期历史，并可随时按 ID 召回任意原始条目（包含图片）。

## 安装

已在 Pi 1.7.0 上测试通过。

```sh
pi install npm:pi-context-freehand
```

或直接从 GitHub 安装：

```sh
pi install git:github.com/lizhian/pi-context-freehand
```

如果只想单次试用，可运行 `pi -e npm:pi-context-freehand`。永久安装后，若 Pi 正在运行，执行 `/reload` 即可生效。

## 工作原理

```mermaid
flowchart TD
    Start["模型看到 [context_freehand] 状态行"] --> Call{"工具回合是否调用 context_freehand？"}

    Call -->|"否，其他工具"| Status["turn_end：通过 context_edit 将状态行附加到最后一条 toolResult"]
    Call -->|"inspect / recall"| ReadOnly["execute：返回条目列表或原始条目分页（含图片）"]
    ReadOnly --> Status

    Call -->|"shorten / drop"| ValidateEdit["execute：校验目标与角色交替规则，返回回执"]
    ValidateEdit -->|"批次完成未中止"| ApplyEdit["turn_end：写入 context_edit（替换或置空）+ 状态行"]

    Call -->|"handoff（单独调用）"| Contest{"更早扩展是否改动了本回合？"}
    Contest -->|否| ApplyHandoff["turn_end：写入 compaction 摘要 + 状态行（部分交接省略本回合）"]
    Contest -->|是| BackOut["turn_end：跳过交接并附带重试提示"]

    Status --> Project["Pi 投影下回合上下文（原始历史留在磁盘，可供 recall / /tree）"]
    ApplyEdit --> Project
    ApplyHandoff --> Project
    BackOut --> Project
    Project --> Start

    AutoCompact["Pi 阈值自动压缩"] -.->|"默认取消，--freehand-auto-compact 可保留"| CompactGate["session_before_compact（溢出恢复与 /compact 不受影响）"]
    StatusCmd["/freehand status"] -.->|"只读快照，不进上下文"| Project
```

每个已完成且包含工具调用的回合结束后，扩展会通过 `context_edit` 将一条 `[context_freehand]` 状态行（当前分支回合数、估算上下文占用、全会话 token 与花费、已运行时长）附加到该回合最后一条 `toolResult` 末尾。这样做可以保持磁盘上和 TUI 中原始工具输出的干净，避免在严格校验角色交替的模型提供商（Bedrock、Gemini、OpenAI 兼容端点）上注入额外的用户角色消息，跨回合保留 prompt cache 前缀，并在该回合日后被 `shorten` 或 `drop` 时自动一并移除状态行。

与 FreeHand 一致，扩展默认关闭 Pi 的阈值自动压缩，把日常上下文清理交由模型自主决定。上下文溢出恢复与手动 `/compact` 仍正常可用；溢出恢复需要 Pi 的 `compaction.enabled` 保持为 `true`（默认值）。如需保留 Pi 的阈值自动压缩，可在启动时传入 `--freehand-auto-compact`。

模型通过单个仅模型可见的工具 `context_freehand` 管理自身上下文：

| 操作 | 作用 |
| --- | --- |
| `inspect` | 按时间顺序展示当前状态行、上下文中的只读条目（`compactionSummary`、`branchSummary`、`bashExecution`）以及可编辑活跃条目（`toolResult`、`assistant`、`user`、`custom`）；每页 30 条（通过 `offset` 翻页），超过一页时额外提示体积最大的前 5 条。自动排除当前进行中的回合以及未发出的出错/中止回合。传入 `archived: true` 可列出已不在上下文中的条目（被 `drop`，或位于 `handoff` / `/compact` 之前）以便按 ID `recall`；默认视图会汇总归档数量。 |
| `shorten` | 用模型撰写的文本（最多 20,000 字符）替换更早的条目，并自动加上 `[context_freehand summary of <id>; use recall for the original]` 前缀。替换内容由模型决定，不强制要求比原文更短。会按原顺序保留 assistant 的 `toolCall` 块、带签名/已脱敏的 `thinking` 块及 `textSignature`；仅包含这些不可替换块的条目会被拒绝改写。 |
| `drop` | 移除更早的条目及其必须一并移除的关联项：`user` 消息会连带整段对话交互（直到下一条 `user` 消息或 `!` bash 输出等只读消息），含工具调用的 assistant 回合会连带紧随其后的 `toolResult`，纯文本 assistant 回复或 `custom` 消息则单独移除。若涉及当前回合，或移除后会导致对话以 assistant 开头、或产生相邻的两个 user / 两个 assistant 回合（严格提供商拒绝此结构），则会拒绝删除。 |
| `handoff` | 必须是该回合唯一的工具调用；若更早的扩展已在同一回合中提出了 `compaction`、消息或针对当前回合的新内容，本次交接不会生效（并提示模型按需重新调用）。其他扩展通过 `tool_result` 钩子附加到交接回执上的文本，以及同回合内对被交接隐藏条目的修改，都会被带入交接摘要中。通过 Pi 的 `compaction` 条目将早期历史压缩为一份可独立阅读的模型摘要（最多 20,000 字符），并在末尾附带新的 `[context_freehand]` 状态行（取代更低回合数的旧状态行）。省略 `id` 时从摘要全新开始（`firstKeptEntryId: null`）；传入 `id`（上下文中非首条消息的 `user`、`assistant` 或 `custom` 条目）时保留该条目及之后的内容原文（同时省略交接回合自身，避免摘要在工具参数中重复出现）。切分点在 `user` 或 `custom` 条目时，生成的结构为“摘要 + user”，与 Pi 内置 `/compact` 一致。更早的条目仍可按 ID 召回。 |
| `recall` | 按 2,000 字符分页读取当前活跃分支上任意 `user`、`assistant`、`toolResult` 或 `custom` 条目的原始内容（包括已被 `shorten`、`drop` 或处于 `handoff` 之前的条目；不含摘要和 `!` bash 输出），并在第一页（`offset: 0`）重新附带原始图片块。 |

所有编辑与交接都会在工具批次未中止且完成后于 `turn_end` 生效。除提供商协议约束外，扩展不对条目体积设硬性门槛：每次编辑都会使被改条目之后的 prompt cache 失效，且编辑调用本身也会留在上下文中，因此系统提示会引导模型优先编辑大条目并批量执行，并在下一条状态行展示效果。

已知限制：与 FreeHand 不同，若提供商拒绝了经过编辑的上下文，本扩展不会自动回滚。Pi 仅对支持会话中动态调整 effort 的 Anthropic 模型，以及 GovCloud 之外的 Bedrock Claude Opus 4.7+ 和 5 系列模型请求丢弃前缀变化后的 thinking 块；其他 Claude thinking 配置（其他直连 Anthropic 模型、Bedrock Claude 4.5/4.6、GovCloud）在早期条目被编辑后重放可能会被拒绝，此时可通过 `/tree` 回到编辑前的节点。

灵感来自 [Microsoft FreeHand](https://github.com/microsoft/FreeHand)（单进程直接编辑记录，无需扩展间协调）。本扩展基于 Pi 原生的 [`context_edit`](https://docs.pi.dev/latest/session-format#contexteditentry) 和 `compaction` 会话条目实现，而非让模型直接改写原始 JSON 对话记录。

## 典型示例

**处理前** — 产生一大段测试日志（`#3`）并误读了一个无关文件（`#4`–`#5`）后，`inspect` 看到的内容：

```text
[context_freehand] turn 3 | context 18,900 / 200,000 tokens (9%) | total in 41,200 (cached 19,800) out 1,450, $0.0520 | 2.1 min elapsed
Active entries (1–7 of 7, oldest first):
#1  a1b2c3d4  user  47 chars  Fix the flaky auth test and run the full suite.
#2  b2c3d4e5  assistant  39 chars  [tool call bash {"command":"npm test"}]
#3  c3d4e5f6  tool bash  42,800 chars  FAIL test/auth.test.ts:42 ... (800 lines of test output)
#4  d4e5f6a7  assistant  46 chars  [tool call read {"path":"src/legacy.ts"}]
#5  e5f6a7b8  tool read  18,500 chars  // unrelated legacy module checked by mistake ...
#6  f6a7b8c9  assistant  120 chars  Found the race in src/auth.ts. [tool call edit ...]
#7  07a8b9c0  tool edit  20 chars  Updated src/auth.ts.
```

**模型在同一回合批量发起两次编辑**（减少缓存失效，并保持工具调用成对）：

```json
{ "action": "shorten", "id": "c3d4e5f6", "summary": "npm test failed only in test/auth.test.ts:42 (token expiry race). Other 84 tests passed." }
{ "action": "drop", "id": "e5f6a7b8" }
```

**处理后** — `turn_end` 生效：`#3` 被替换为精简摘要，`#4` 与 `#5` 作为一对工具调用/结果被一并移除（共应用 3 条 `context_edit`；原始记录仍完整留在磁盘上供 `recall`）：

```text
# 附加在本次编辑回合最后一条 toolResult 上的状态行：
[context_freehand] turn 4 | context ~3,600 / 200,000 tokens (2%) | 3 edits applied | total in 60,400 (cached 38,500) out 1,620, $0.0640 | 2.4 min elapsed

# 活跃上下文中的早期条目（本次编辑回合本身会保留到后续 drop 或 handoff）：
Archived: 2 (inspect archived=true, then recall by id)
#1  a1b2c3d4  user  47 chars  Fix the flaky auth test and run the full suite.
#2  b2c3d4e5  assistant  39 chars  [tool call bash {"command":"npm test"}]
#3  c3d4e5f6  tool bash  156 chars  [context_freehand summary of c3d4e5f6; use recall for the original] npm test failed only in test/aut
#4  f6a7b8c9  assistant  120 chars  Found the race in src/auth.ts. [tool call edit ...]
#5  07a8b9c0  tool edit  20 chars  Updated src/auth.ts.
```

等修完这个 bug、阶段结束后，模型还可以单独调用一次 `handoff` 并写明可召回 ID（如 `c3d4e5f6`），把前面全部回合收拢为一条独立的 `compaction` 摘要，同时原始条目依然能按 ID 召回。

## 状态查看命令

运行 `/freehand` 或 `/freehand status` 可查看当前会话的上下文处理快照，且不会向模型上下文写入任何内容：包括当前分支活跃字符数 vs 原始字符数（含 `/compact` 的效果）、活跃/归档条目数、体积最大的前 3 条活跃条目、自动压缩开关状态、全会话缓存命中率与花费，以及当前分支上 FreeHand 的调用次数与实际生效次数。在打印模式（`-p`）下，报告会输出到 `stderr`（受 Pi 的 stdout 保护机制接管）。

## 不要与其他修改上下文的扩展混用

本扩展假定自己是唯一改写上下文的扩展。它在回合中只读取自己提出的变更，无法预知同一回合其他 `turn_end` 处理器最终留下的投影，因此若两个扩展在同一回合编辑相同条目，可能会互相覆盖：例如 `shorten` 摘要可能基于修改前的原文生成从而盖掉未读修正，或带入交接摘要的文本包含同回合稍后被撤回的修改。当更早的处理器已提出压缩、消息或新内容时，`handoff` 仍会主动退让，但如果该处理器同时隐藏了交接回执，“请重新调用”的提示将无处附着。此外，`/freehand status` 统计已删除条目数时也假定没有其他扩展写入 `replacement: null` 的 `context_edit`。

建议单独使用本扩展。仅读取会话、新增无关工具、或在其他回合修改条目的扩展通常不受影响。若确实与其他改写上下文的扩展同用，需留意模型偶尔可能基于过期内容行动，关键时刻请配合 `inspect` 或 `recall` 核对。

## 测试

在 `PATH` 中包含 Pi 1.7.0 的环境下运行 `npm test`。CLI 测试使用 Pi 内置的脚本化 Faux 提供商与隔离会话目录，无需任何凭据或在线模型服务。

## 社区

- [LINUX DO](https://linux.do)
