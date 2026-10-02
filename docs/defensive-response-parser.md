# 防御性模型响应与不可信 Prompt

任务 3.4 复用 `src/domain/finding.ts` 的 `FindingSchema`，没有第二份 Finding Schema。`prompt-safety.ts` 把输入当作数据；`response-parser.ts` 在本地决定哪些候选可以成为 Finding。模型不能决定门禁、切换角色或执行工具。

## 两条客户端入口

- `OpenAICompatibleReviewer.review(units, options)` 保留 3.1 的原始候选端口：完成基本 envelope 校验、围栏清洗和控制字段拒绝，返回 `rawFindings`。该数组仍是不可信候选，不能直接进入门禁。
- `reviewValidated(units, fileChanges, options)` 使用同一网络客户端并调用 `DefensiveResponseParser`，返回经 Zod 与位置验证的 `findings`、固定代码 warnings、局部 coverage、注入检测记录及实际 usage。持有原始 FileChanges 的调用方应使用此入口或自行调用解析器。

`DefensiveResponseParser.parse(input, context)` 是无网络同步入口；`parseWithRepair(input, context, { repair, signal })` 通过显式注入的回调至多申请一次格式修复。context 包括 FileChanges、实际发送的 ReviewUnits，以及可选 skippedUnitIds / upstreamComplete。

## Prompt 隔离和位置映射

可信 system 指令是固定文本加从已有 FindingSchema 导出的 JSON Schema；源码、注释、路径、标识符及模型旧响应均不会拼入 system/developer 指令。每次请求只有 system、user 两条消息，不采用模型提供的角色或工具描述。

所有 ReviewUnit 通过既有 `{ units, contexts }` JSON 封装，保留 ContextBlock 共享引用。统一 `serializeUntrustedJson` 对 JSON 中的 `<`、`>`、`&`、反引号和 Unicode 行分隔符做可逆 Unicode 转义；普通引号、反斜杠和换行由 JSON.stringify 处理。JSON.parse 后源码完全恢复。规划器和请求构造共用该序列化，避免转义膨胀发生在预算计数之后。

启发式检测涵盖大小写/空白变化的角色前缀、规则覆盖、空 findings/pass 指令、密钥外传要求和分隔符/聊天模板伪装；文件名与其他元数据同样检测。检测记录只保留类别、单元/块归属、原始 ContextBlock 字符串内的 UTF-16 半开偏移及可定位的源行号，不把匹配片段作为指令发送。偏移始终相对于转义前的数据；没有源范围的元数据行号为 null。

检测不命中不代表可信。检测命中时数据仍留在隔离字符串中，不破坏源码或自动剔除业务 TODO、安全注释；没有因此伪造 coverage 跳过。启发式与转义不能保证模型永远不受注入影响，强制边界是后续本地控制字段拒绝、严格 schema、位置验证及独立 Policy Engine。

## 输出清洗与拒绝规则

解析器去掉开头围栏，以跟踪嵌套括号和 JSON 字符串转义的扫描提取单个 JSON 值，允许前后普通说明。不能使用贪婪正则简单截取首尾花括号，因为证据字符串本身可能含括号。多个 JSON 值、超出大小/深度上限等情况拒绝，而非选择看起来无问题的空结果。

在 JSON.parse 之前扫描并解码键名，随后递归检查所有对象层级。`shouldBlock`、`pass`、gate/decision、角色、工具/函数调用和命令等控制键显式拒绝；大小写、全角、下划线/空白及转义键名不能绕过。位于即将删除的普通 metadata 内的控制键也拒绝；重复父键覆盖掉的控制字段不会因 JSON.parse 的后值覆盖而消失。控制违规不可修复，不会被默默过滤。证据字符串中引用这些词仍然是描述性数据。

仅对普通兼容字段做白名单选择，再调用原始严格 FindingSchema；所有必填字段、类型、severity、confidence 等限制原样复用。缺字段不虚构默认值，一个 schema 无效候选使该响应进入失败/有界修复路径。固定诊断仅给出原因代码和候选索引，不输出模型原文或 Zod 原始异常。分析来源最终由本地固定为 llm，模型不能冒充 deterministic 分析器。

单个响应最多 2,000,000 个 UTF-16 单元、64 层 JSON 嵌套、1000 个候选。身份重复的 id 保留首个并记录拒绝；语义重复但 id 不同的 Finding 留给 M4 去重。

## 位置验证

以 FileChange 的 side-specific basePath/targetPath 与相应快照为权威，校验文件确实存在、快照可用、行号不超出物理行数。reviewUnitId 必须属于该 FileChange 且未跳过；rename/copy 的两侧分别定位。合法区间必须完整落入实际发送的变更行或 scope/fallback 块的区间并集，不能跨未审查的空隙，也不能在 scope 已裁剪后依赖旧 unit.range 冒充覆盖。

未知文件、错误侧、虚构单元、超范围行号和无法验证的位置会被剔除并记录 warning，`rejectedFindings` 增加，局部 coverage.complete 为 false。不会把越界行号强行 clamp 成貌似可信的位置。允许经过文件归属校验的 file-level Finding；location=null 的全局模型候选无法验证，予以剔除。合法空 findings 不覆盖调用方提供的 skippedUnitIds、upstreamComplete=false 或 budget.truncated 记录；这些仅为局部解析覆盖信息，不替代 3.5 的系统 CoverageTracker。

## 一次格式修复与预算

只对 invalid-json / invalid-schema 允许一次修复；控制字段、位置幻觉、上下文损坏和响应限制不会触发修复。第二次仍无效直接失败，没有递归。初次请求的 transport retry 延续 3.3 配置；修复请求强制 maxRetries=0，因此修复本身只有一次 HTTP 尝试，即使遇到 429/5xx 也不追加修复请求。

客户端仅在显式提供 `repairBudget: { counter, maxInputTokens, maxOutputTokens }` 时允许修复；调用方必须事先将这笔额外额度计入仓库/文件成本预留。修复前使用 TokenCounterPort 对含固定指令、旧响应和原始上下文的完整序列化请求体重新计数，超过预留不发 HTTP，输出上限设置为 maxOutputTokens。默认无 repairBudget 时失败关闭，不消费未预留费用。不同模型的真实计费仍取决于注入的计数器及调用方的安全余量。

修复输入仍只有固定 system 与隔离的 user JSON；旧响应放入 previousResponse 字符串，不采纳其外部操作建议。已知运行时凭据若被服务端回显，仅从旧响应字符串中脱敏，不改写可信指令或 JSON 字段名。整个 validated review 的超时覆盖首轮、计数、修复和最终解析，取消可打断异步计数/回调；实际 usage 合并两次成功 HTTP 响应报告的计数，任一缺失时保留 null。未报告的传输失败费用不伪造为 0。

## 离线验收

两个新增测试套件使用固定 FileChanges / ReviewUnits 和全局 Mock fetch，不读取真实 Key，不连接外部模型。除纯解析边界外，端到端测试捕获首轮与修复请求，核对角色、转义、预算计费、密钥隔离、修复次数和 coverage；同时回归受共同序列化和客户端接入改动影响的 3.2、3.3 测试。
