# 本地策略引擎（4.3）

入口为 `src/engine/policy/index.ts`：

```ts
const engine = new PolicyEngine(POLICY_PRESETS.default);
const decision = engine.evaluateGate(normalizedFindings, coverageReport);
// 等价：evaluateGate(normalizedFindings, coverageReport, config)
```

输入 Finding 应来自 4.2，CoverageReport 应来自 M3.5。也接受 AnalysisCoverage 摘要，但摘要无法表达计数完整时仍存在的软降级或 Hard Failure，实际流程应传完整 CoverageReport。无网络、模型、环境变量、时钟、随机数或 locale 依赖；输入均不修改。构造器复制配置，外部后续修改配置不影响引擎。

## 配置及优先级

| 预设 | 最低严重级别 | 最低置信度 | 要求完整覆盖 | 软降级 |
| --- | --- | --- | --- | --- |
| default | error | 0.8 | false | fail-closed |
| strict | warning | 0.8 | true | fail-closed |
| lenient | critical | 0.9 | false | fail-open |

预设及其嵌套列表均冻结；黑白名单默认空。可传部分配置，包含部分 coveragePolicy，缺省项由严格 PolicyConfigSchema 补齐。非法级别、非有限/超界置信度、空规则名、未知配置字段直接抛出 PolicyInputError，不猜测配置。

1. Hard Failure（state=hard-failure、toolError=true 或 hard issue）抛出 CoverageHardFailure，不生成 pass/block；不被 fail-open、白名单或已有阻断 Finding 覆盖，退出码留给 4.5。
2. ignoredRuleIds 优先于 blockedRuleIds；同时命中以显式豁免为准，记录 ignored-rule。
3. blockedRuleIds 不受严重级别/置信度阈值限制，记录 blocked-rule。
4. 其他 Finding 只有 severity 和 confidence 均达到阈值才阻断，比较为 `>=`。级别足够但置信度不足时记录 low-confidence notice。
5. coverage.complete=false 且 requireFullCoverage=true 必阻断，即使 onDegradation=fail-open。
6. 不完整覆盖或软降级状态/issue：fail-closed 阻断；fail-open 记录 notice，但不能撤销其他策略的阻断。数值覆盖完整仍可能有降级，因此不能仅检查计数。无 Finding 且无覆盖率阻断时 pass；空 Finding 不覆盖 fail-closed 要求。

模型 `shouldBlock/pass/decision` 等额外字段被 FindingSchema 严格拒绝。title/message/evidence/tags 均不能作为控制指令，source/category 也不绕过本地阈值。重复 fingerprint 表示未经完成去重的输入，抛出 invalid-findings；引擎不在此猜测冲突结果。

## 输出与兼容

沿用 GateDecisionSchema 的 status/triggers/counts/coverage，向后兼容增加 decision/triggeredPolicies/summary。旧存档允许缺失新增字段，新引擎始终提供；decision 与 status 必须一致且只输出 pass/block。旧 indeterminate 仍可被存档 schema 读取，新引擎遇到工具错误抛异常。

- blockingFindingIds 是去重并排序的 **fingerprint**，不是 provider id。
- triggeredPolicies 记录 policy、effect（block/notice/ignore）、findingId（fingerprint 或 null）、ruleId 和固定 reason。覆盖率原因没有关联 Finding，不伪造 ID。仅因覆盖率阻断时 blockingFindingIds 可以为空。
- triggers 保留阻断策略名称集合；counts 统计全部输入 Finding（包括豁免项），不会隐藏实际发现。summary 为固定格式人类可读文本；结构化字段承担机器判读，不输出 Finding 的源码证据。
- blockingFindingIds、triggers、triggeredPolicies、coverage.skippedFiles 均以固定字符顺序排序；输入 findings、规则列表、skippedFiles 的排列不改变结果。返回 coverage 保留原始完整性，不把 fail-open 伪装成完整审查。

错误信息只包含 invalid-config/invalid-findings/invalid-coverage 代码，不回显原始凭据或源码。此任务只提供引擎和配置，不接入终端 reporter、CLI 或退出码映射。
