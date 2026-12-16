# Coverage 统计与降级报告

`CoverageTracker` 只接受领域 `FileChange` / `ReviewUnit` 和端口错误，不依赖 Git、网络、模型适配器或 Policy Engine。

## 统计口径

- 分母来自 diff 的 addition / deletion，按 `fileChangeId + side + line` 去重。base:4 与 target:4 是两条不同的变更行，context 行不进入分母。
- 成功记录只统计实际提交的 ContextBlock 范围与变更行集合的交集；ReviewUnit 重叠、重复 hunk、重复回调和多个分析层不增加去重总量。仅声明 changedRanges 而没有源码载荷不能算行覆盖。
- `coverage` 严格满足既有 `AnalysisCoverageSchema`，可直接用于 `ReviewResult.coverage`。`analyzedFiles` 指至少接受一次有效分析的文件数，并非完整语义覆盖文件数。行/文件比例分母为零时返回 null。
- 报告的 `files`、`layers` 区分 semantic / deterministic / fallback。fallback 可计入已分析总量，但不计为完整语义分析。裁剪即使覆盖所有变更行，`complete` 仍为 false。
- 确定性分析缺失 `unit.syntax` 时实际使用词法扫描，即使 scope 没有 fallback 标记，也会记录 deterministic 层的 `parse-fallback`，不能报告 complete。空 syntax 数组表示有效 AST 未发现相关语法节点，不属于降级；语义层不因缺少规则语法数据单独降级。
- `skippedFiles` 保留受影响文件/原因，允许部分分析文件同时出现在此处；`issues` 补充受影响的侧、去重行号和分析层级。未执行的部分明确记录 unreviewed。

## 调用顺序与状态

1. 以完整 FileChange 集合构建 tracker，默认必需层为 semantic。binary 自动登记；generated / unsupported-language 等由输入或语言能力选择阶段调用 `skipFile`。
2. 对预算规划器跳过单元调用 `skipUnits(units, "over-budget")`。对通过分析/响应校验的批次调用 `recordSuccess`，合法空 findings 同样是成功。不得对未校验或部分被拒绝的响应整体标记成功：应分别登记有效单元与失败/跳过单元。
3. HTTP 重试耗尽后调用 `recordFailure`；不要把中间重试计为独立批次。认证、取消和非端口异常立即抛出 `CoverageHardFailure`。Git 损坏、内部契约、配置或写出失败通过 `fail(reason)` 中断。
4. `finish()` 将有失败但无成功的必需分析层判为 required-analyzer-unavailable，并抛出硬故障；同样的超时在其余批次成功时为软降级。全部由于能力/预算而跳过是软降级，不冒充 complete。Hard 状态不可恢复，后续成功不能覆盖它。
5. 正常返回的 report 是 complete 或 soft-degradation；捕获硬故障只能输出其诊断 report，不能生成成功 ReviewResult。报告不生成 Finding、不决定 pass/block。M4 承接 Soft coverage policy 与 Hard 工具错误退出映射。

`snapshot()` 可检查执行中的覆盖情况，尚未完成的工作会显示 unreviewed；最终应使用 `finish()`，确保必需分析器失败聚合生效。所有报告均为可 JSON 序列化的副本；不保留外部异常消息、cause 或密钥。

## 验证

`tests/engine/coverage/coverage-tracker.test.ts` 使用本地 fixture；Vitest 全局默认禁止真实 fetch，适配器测试必须显式 Mock。真实 GLM 联调仅在 `scripts/smoke-glm4.ts` 中由用户显式执行，脚本不属于 Vitest 的 `tests/**/*.test.ts` 集合。

验收记录（2026-09-22）：Coverage 35 项、全量 23 文件 / 669 项通过；typecheck、lint、format:check 全部通过。

## 手动 GLM 联调

从项目根目录执行 `pnpm exec tsx --env-file=.env scripts/smoke-glm4.ts`。脚本也会以 Node 原生 `loadEnvFile` 读取根目录 `.env`，并将三个环境变量显式传给客户端。不会上传仓库源码，仅发送内置的 `firstName` 函数修改；目标固定校验为智谱 HTTPS API 根路径。网络超时 60 秒、并发 1、传输重试 0、输出预算 2048 Tokens；最多一次独立格式修复，修复输入估算上限 12000 Tokens、输出预算 2048 Tokens。失败返回非零且不打印原始错误或凭据。

2026-09-22 实测 `glm-4-flash` 成功，退出码 0：

```json
{
  "latencyMs": 13780,
  "usage": { "promptTokens": 835, "completionTokens": 204, "totalTokens": 1039 },
  "repaired": false,
  "warnings": [],
  "finding": {
    "severity": "warning",
    "confidence": 0.8,
    "title": "Potential Null Reference",
    "message": "The code may throw a TypeError if users[0] is null or undefined.",
    "path": "smoke/first-name.ts",
    "side": "target",
    "line": 2
  },
  "coverage": {
    "totalFiles": 1,
    "analyzedFiles": 1,
    "totalChangedLines": 2,
    "analyzedChangedLines": 2,
    "skippedFiles": [],
    "complete": true
  }
}
```

此记录是一次真实通信与本地契约校验结果，不是模型质量基准或 M4 门禁通过判定。真实网络联调不加入自动化测试，也不要求重复运行产生相同 Finding。
