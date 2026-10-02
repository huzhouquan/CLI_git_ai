# Finding 归一化与去重（4.2）

入口：`src/engine/findings/index.ts`。本模块不访问 Git、网络、模型或 Policy Engine，不增加 `shouldBlock`。原始输入和 ReviewUnit 均不修改。

```ts
const normalized = rawFindings.map((finding) =>
  normalizeFinding(finding, { units: reviewUnits }),
);
const findings = deduplicateFindings(normalized);
```

## 归一化契约

- `normalizeFinding(input: unknown, context)` 使用严格 Zod 校验。枚举去首尾空格并转小写；文本折叠连续空白；evidence/tags 去重并按字符序排序。允许十进制数字字符串，单行区间缺失 endLine 时取 startLine。置信度超界、非正整数行号、倒置区间、未知字段与策略字段直接拒绝，不静默钳制或丢弃。
- `id` 和 `fingerprint` 一律重新生成，不信任模型给定的标识。id 为 `finding:<fingerprint>`。缺失 location 归为 `null`（全局）；有路径而 range 缺失时归为 `null`（文件级），不填行 1。
- 路径保留大小写、中文、百分号和文件名空格；去除相对路径中的 `.` 与重复 `/`。拒绝绝对路径、盘符、NUL 和任何 `..` 段。只有显式 `{ pathFormat: "windows" }` 才把反斜杠转成 `/`，避免改写 Git 原生文件名。
- 锚点依据是可信 ReviewUnitBuilder 的 `id/path/primarySide/changedRanges`。具体位置必须匹配路径与主侧，指定 reviewUnitId 时还必须属于该单元；整个行区间必须被变更范围覆盖，不能跨历史行空隙。Builder 已将新增/修改归 target，纯删除归 base；本模块拒绝错误侧别，不把 base 映射到 target 同号行。文件级位置也需匹配单元的路径和主侧。无上下文仅允许不绑定单元的全局 Finding。
- `FindingNormalizationError.code` 区分 invalid-finding、invalid-context、unknown-anchor、outside-changed-lines。错误不回显输入、证据或 Zod 的原始值。调用方应显式处理拒绝，不把失败当作“无发现”。

## 指纹 v1

SHA-256 对 UTF-8 编码的 JSON 元组求摘要：

`["finding:v1", ruleId, path|null, side|null, startLine|null, endLine|null, normalizedTitle, normalizedEvidence[]]`

标题与证据折叠连续空白；证据按集合排序，所以 CRLF/LF、缩进、数组顺序与重复条目不影响指纹。JSON 保留字段边界，避免字符串拼接歧义。source、severity、confidence、message、tags 和 reviewUnitId 不参与身份，因此严重级别提升不改变同坐标缺陷身份。`generateFindingFingerprint` 面向已经符合领域路径/坐标契约的对象；原始格式输入先经过 normalizeFinding。

## 合并策略

`deduplicateFindings` 消费已经过锚点校验的 Finding；再次进行严格字段校验和指纹重算，但不猜测缺失的变更上下文。

1. 路径、侧别、位置层级必须相同，行区间必须相交；相邻不相交的行不合并。file/global/line 分属独立空间。
2. 未知规则需要 ruleId、归一化 title 与 evidence 全部相同。内置明确别名：hardcoded-secret/exposed-secret/api-key-leak → secret-rule；console-log/no-console → console-call；no-debugger → debugger-statement；no-eval/dynamic-code-execution → dangerous-api-rule。这些已知缺陷族允许标题/证据措辞不同。4.1 debug-rule 按其固定证据细分 console、debugger、TODO、FIXME、HACK，防止同一行不同问题互相吞并。
3. 额外别名通过 `ruleAliases: { "vendor-secret": "secret-rule" }` 显式声明，值为最终规则名，不接受链式/循环映射。自由文本意义相近、任意新规则 ID 不做猜测式合并。
4. 优先选择 deterministic；同来源按 confidence、severity 降序，再按 fingerprint 和完整规范化内容确定胜者。保留胜者 title/message/evidence/remediation/category/reviewUnitId；severity 取成员最高值，tags 取并集并添加 `source:deterministic` / `source:llm`。不把 LLM 的未脱敏证据或描述拼回确定性结果。合并不是对任意原始 LLM 字段的通用脱敏器。
5. 分组要求所有成员具有共同交集，输出位置使用这个交集并重新生成指纹。宽范围报告只能归入一个稳定选定的组，不通过传递性重叠把两处独立缺陷连接起来；再次去重不继续收缩组数。若多个密钥/API 在完全相同的行区间且属于同一缺陷族，当前无列坐标契约无法区分每次出现，这是行级治理的限制。
6. 最终排序：path 升序 → target/base → startLine 升序 → severity 降序 → fingerprint 升序。文件级排在同路径同侧具体行之后，全局结果最后。字符串比较使用固定 UTF-16 字符序，不依赖运行环境 locale。

此输出是本次完整批次的确定性结果；不要假定先分批丢弃证据、再去重与全批次处理等价。去重组查找在同路径同缺陷族密集输入下最坏为平方复杂度。本任务未实现门禁裁决或 CLI 接线。

## 验收

测试覆盖：多种输入格式、严格 schema/策略字段拒绝、Windows 路径来源、中文文件名、双侧锚点与 rename、变更行空隙、文件/全局位置、指纹维度隔离、跨分析器脱敏证据保留、严重级别提升、重叠/相邻/宽范围桥接、自定义别名，以及全部 120 种固定输入排列的逐字段输出相等与再次去重幂等性。运行记录见 TASKS.md 的 4.2。
