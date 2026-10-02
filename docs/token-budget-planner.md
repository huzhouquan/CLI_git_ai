# Token 分层预算与装箱契约

`new TokenBudgetPlanner(config, counter?).plan(units)` 返回 `Promise<TokenBudgetPlan>`。计数仅依赖 `TokenCounterPort`，省略时使用 `CharacterTokenCounter`。输入接受 M2 的深度冻结单元，经过领域 Schema 校验并复制；规划不修改调用方数据，不执行网络请求、并发控制或重试。每次调用独立，不共享预算余额。

## 预算口径

配置中的数值必须为非负安全整数。`maxTokensPerRequest` 必须大于 system、输出预留和安全余量之和；仓库/文件/单元配额可以为零。

| 字段 | 含义 |
| --- | --- |
| `repoMaxTokens` | 全部批次的总预留上限，包括首次请求和配置的重试 |
| `fileMaxTokens` | 单文件跨批次的累计预留上限 |
| `maxUnitsPerFile` | 单文件可调度的单元数量上限 |
| `maxTokensPerUnit` | 单单元序列化后的 payload 上限，包括 JSON 包装 |
| `maxTokensPerRequest` | 每次请求的输入、输出预留和安全余量总上限 |
| `systemInstructionTokens` | 调用方提供的固定 system 指令及模型消息框架开销 |
| `reservedOutputTokens` | 每次请求预留的输出上限 |
| `safetyMargin` | 每次请求的额外安全余量 |
| `maxRetries` | 默认 0；提前为每次可能的重试预留完整请求额度 |

`effectiveCapacity = maxTokensPerRequest - systemInstructionTokens - reservedOutputTokens - safetyMargin`。

`payloadTokens` 来自对最终数据字符串的 `countTokens` 调用；`inputTokens = payloadTokens + systemInstructionTokens`；`totalTokens = inputTokens + reservedOutputTokens + safetyMargin`；`budgetedTokens = totalTokens * (1 + maxRetries)`。仓库累计 `budgetedTokens`，不以初始估算值作为放行依据。

文件配额采用保守的投影口径：对每个批次中属于该文件的单元独立序列化、去重、计数，再计入完整的固定开销和重试预留。因此混合文件批次的各文件额度之和可能大于仓库实际预留。该选择防止把整个请求的包装/输出成本遗漏在文件约束之外；文件数量上限跨批次累计。合箱后更新该文件与仓库额度，允许去重释放的空间继续接纳单元。

这些都是规划预留，不是 provider 实际 usage。未来执行器必须遵守 `maxRetries`、输出预留和剩余额度，不能执行未预留的额外重试；真实用量统计属于后续执行层。

## 确定性 BFD

先处理较高 `budget.priority`；同优先级按重新调用 `countUnitTokens` 得到的估算降序，再按 POSIX path、primarySide、startLine、id 升序破同分。字符串使用固定字典比较，不依赖系统 locale；空 range 的起始行排序值为 0。旧单元缺少 budget 时，沿用 M2 的作用域权重加变更行数策略。已有 priority 作为上游风险排序信号，规划器不凭空推断不存在的风险类别。

对每个单元试装所有已有箱：序列化、去重并重新计数，筛掉违反请求/文件/仓库配额的候选，选择剩余容量最小的箱；相同剩余容量按箱创建顺序决定。没有可用箱才尝试新建。单元未能容纳时记录跳过，继续尝试后续较小单元，不因一个大单元耗尽可利用的碎片空间。

该算法是确定性启发式，不承诺全局最优。TokenCounter 必须对相同输入返回相同结果。计数异常、非整数/负数/非有限数、算术溢出和重复单元 ID 都会中止规划，不返回可派发的半成品。

## 去重与适配器交接

`serializeReviewBatch` 产生固定的 `{ units, contexts }` JSON 数据封装。同一 owning file 内，ContextBlock 的 path、side、range、source 和 content 全部相同才共享；不同文件、不同侧和不同位置不能仅凭文本相同就合并。每个单元的 `contextRefs` 保留上下文归属。调度字段 priority、estimatedTokens、estimatedByteLength 不进入模型数据；截断标记和省略类型仍保留。

批次同时提供完整 `units` 和不可变字符串 `serializedRequest`。`units` 保留独立上下文，便于领域代码消费；真正的传输去重体现在 `serializedRequest` 中。适配器必须使用该字符串或相同序列化函数；若改变包装、追加提示词或修复请求，必须重新计费后放行。固定消息框架开销由 `systemInstructionTokens` 显式预留。3.4 已将规划与网络发送统一到可逆的不可信 JSON 转义；详细边界见 `docs/defensive-response-parser.md`，修复额度必须另行显式预留。

默认字符计数是启发式，不能保证真实模型的 Token 上界。精确 tokenizer 可通过同一端口注入；所有“重新计数”保证均相对于注入的计数器，不代表已取得 provider 的真实 usage。

## 超大单元与 Coverage

超过单元 payload 上限或单箱容量时，按 adjacent → declaration → imports → scope → fallback 顺序尝试移除完整上下文层。每步都检查剩余块能否覆盖主侧所有 changedRanges；不会切碎源码、删除任一侧 patch 或用空上下文冒充已审查。scope/fallback 只有在其变更锚点仍被其余块完整覆盖时才可省略。裁剪保留原 id、range 与 changedRanges，以原单元身份追踪来源，无新建拆分子单元。

发生裁剪时设置 `budget.truncated`、合并 `omittedContextKinds`、追加 `truncationReason`，重新计算字节长度与 Token。仍超限则记录 `reason: over-budget`，`limit` 区分 unit、request、repo、file-tokens、file-units。

Coverage 是规划阶段记录：`scheduled` 不等于已成功 analyzed。每个原始单元恰有一条 scheduled/skipped 记录，部分文件同时保留已调度与已跳过 ID。发生任何跳过或上下文截断时 `complete = false`；空输入的规划完整性为 true。不能直接把这些计数写成最终 AnalysisCoverage 的成功分析计数。

## 验收指标

利用率为 `payloadTokens / (批次数 × effectiveCapacity)`，无批次时为 0。逐单元基线只比较相同已调度、已裁剪的单元；`contextTokensSaved` 比较同批次不共享上下文的序列化计数，不把减少请求的固定开销混入此指标。

- 容量 100、独立大小 `[60,60,40,40]`：两个满箱，总 payload 200，利用率 100%，请求数从 4 降至 2。
- 两个单元各带 10 Token patch 和同一份 50 Token imports，另有一个 30 Token 单元：独立 payload 总量 150，去重后一个 100 Token 满箱，上下文节省 50 Token，请求数从 3 降至 1。

以上算法样例使用明确的人工 TokenCounter 固定成本；另有真实 JSON + 默认字符估算器测试校验包装、转义和共享引用的计费一致性。
