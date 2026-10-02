# 数据契约与坐标

领域对象均可 JSON 序列化，定义在 [src/domain/index.ts](../src/domain/index.ts)。
严格 Zod Schema 阻止未知控制字段进入领域对象。ReviewResult.schemaVersion 固定为 "1"；
BenchmarkResult.schemaVersion 是独立的 "1.0.0"。

## FileChange → ReviewUnit

FileChange 包含 id、kind、basePath/targetPath、mode、similarity、isBinary、languageHint、
origin（staged/pull-request）、可选 base/target SourceSnapshot 和 hunks。
新增没有 base、删除没有 target；rename/copy 保留两侧路径，不靠 target 同号行表示删除。
SourceSnapshot 带 revisionId、原始 UTF-8 byteLength、encoding、eol、content。
Hunk context 同时有 baseLine/targetLine；addition 的 baseLine=null；deletion 的 targetLine=null。
行号 1-based，LineRange 为 startLine/endLine 闭区间；仓库路径使用 POSIX 语义。

ReviewUnit 包含 id/fileChangeId/path/primarySide、scopeKind/name/range、changedRanges、
两侧 ContextBlock、估计字节、fallbackReason/truncationReason 与可选预算/语法投射数据。
每块上下文记录 path/side/range/source/content；共享序列化使用 contextRefs 保留归属。
Unit 可以包含未修改的上下文，但 Finding 的锚点必须落在主侧 actual changed lines。
构建器输出冻结数据；AnalyzerPort 接口是 analyze(readonly ReviewUnit[]): Promise<Finding[]>。

## Finding：分析结果，不是门禁意见

字段为 id、fingerprint、source、ruleId、category、severity、confidence、title、message、
evidence、remediation、location、reviewUnitId、tags。
source 为 deterministic/llm；本地规则 category=deterministic；severity 为 info/warning/error/critical。
confidence 在 0..1 内，fallback 为 0.6。Schema 不包含 shouldBlock，额外该字段会拒绝。

location=null 为全局发现；location.range=null 为文件级；base/target 不能随意互投。
正常定位 Finding 经归一化校验 unit 归属与变更区间。历史代码缺陷不因出现在 context 而上报。
规则/路径/side/区间/规范 title/evidence 的 SHA-256 形成稳定 fingerprint；空白差异会归一化。
API 不接受在无精确行位置时伪造行 1。

<!-- contract:finding -->
```json
{
  "id": "example",
  "fingerprint": "example-fingerprint",
  "source": "deterministic",
  "ruleId": "dangerous-api-rule",
  "category": "deterministic",
  "severity": "error",
  "confidence": 1,
  "title": "Dynamic execution",
  "message": "Review the untrusted dynamic execution call.",
  "evidence": ["eval call"],
  "remediation": null,
  "location": { "path": "src/demo.ts", "side": "target", "range": { "startLine": 2, "endLine": 2 } },
  "reviewUnitId": "unit-example",
  "tags": ["ast"]
}
```

这里的 fingerprint 为契约示意；正常运行器会计算真实 SHA-256。

## Coverage 与 GateDecision

AnalysisCoverage 包含 totalFiles/analyzedFiles、totalChangedLines/analyzedChangedLines、
skippedFiles[{path,reason}] 和 complete。analyzed 是所有分析层的并集，CoverageReport 另外
保留 deterministic/semantic/fallback 分层、changedLines 与 Soft/Hard issues。
因此 analyzedChangedLines 达到总数仍可能因 semantic 未执行而 complete=false。
被跳过文件不计入语义分析覆盖；计划 scheduled 也不代表已成功 analyzed。

GateDecision.status 为 pass/block/indeterminate。PolicyEngine 正常返回 pass/block，
decision 与 status 一致；blockingFindingIds 是排序后的 fingerprint；triggeredPolicies 记录
effect、策略、findingId/ruleId、reason；summary、counts、coverage 同属本地输出。
旧存档允许 decision/triggeredPolicies/summary 缺省；正常 PolicyEngine 会填全。
Hard Failure 最终由 app/exit 层映射为 2，即使此前已经存在 blockingFindingIds。

<!-- contract:review-result -->
```json
{
  "schemaVersion": "1",
  "findings": [],
  "decision": {
    "status": "pass",
    "decision": "pass",
    "blockingFindingIds": [],
    "triggers": [],
    "counts": { "info": 0, "warning": 0, "error": 0, "critical": 0 },
    "coverage": { "totalFiles": 0, "analyzedFiles": 0, "totalChangedLines": 0, "analyzedChangedLines": 0, "skippedFiles": [], "complete": true },
    "triggeredPolicies": [],
    "summary": "PASS: empty input."
  },
  "coverage": { "totalFiles": 0, "analyzedFiles": 0, "totalChangedLines": 0, "analyzedChangedLines": 0, "skippedFiles": [], "complete": true },
  "diagnostics": []
}
```

## 跳过、规则范围与报告

binary 没有文本 AST；submodule 不审查子仓库内容；unsupported-language 不生成语义单元。
staged 超大 blob/总上限可记录 blob-too-large/total-size-limit；PR batch 协议读取超限可能硬失败。
generated 目前是 Coverage 可表示的原因，不代表 CLI 已自动检测所有生成文件。
调试/TODO/危险 API 是语法/词法检测，未做完整绑定解析或跨文件污点分析；
高熵凭据扫描也有模式覆盖限制。普通字符串/注释排除由规则具体语义决定。
凭据命中证据遮蔽，最终 reports 还有独立脱敏边界；debug raw 输出需谨慎处理。

SARIF critical/error→error、warning→warning、info→note；target 位置为 URI 编码的仓库路径
与 1-based region。Base 发现省略 locations，在 properties.baseAnchor 和
locationOmittedReason 保留原锚点与删除原因，partialFingerprints 保存稳定 fingerprint。
Workflow annotation/PR inline 仅支持实际 target addition；其他位置保留 summary/properties。
