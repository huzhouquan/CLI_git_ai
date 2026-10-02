# 基准口径、版本与可复现性

本页对齐 [Benchmark Suite](../benchmarks/README.md) 与
[类型契约](../benchmarks/types.ts)。默认运行器只执行本地确定性分析，
禁止外部网络，不读取模型密钥。它没有真实模型评测模式。

## 标注与匹配

Corpus v1（数据语义版本 `1.0.0`）包含 30 个合成 TypeScript 用例：20 个
正样本、10 个显式负样本，其中 3 个 base 删除用例。Smoke 有 6 个用例。
它们是小型规则回归库，不是来自生产仓库的独立专家评测。
所有密钥形状字符串均为人工合成，私钥样例只有头部，不含可用私钥。

GroundTruthLabel 必须包含语义版本、ruleId/category、POSIX path、target/base
及 1-based 闭区间；缺失标注不等于负样本，只有显式 `labels: []` 才是负样本。
版本、ID、路径/侧别或区间错误均拒绝进入评测。

[matcher.ts](../benchmarks/matcher.ts) 使用确定性的最大基数二分图匹配：
rule/category/path/side 完全相同且两个区间端点都在配置容差内，才能连边。
稳定顺序与距离偏好解决冲突，增广路径避免局部贪心遗漏可匹配标签。
每项预测、每个标注最多匹配一次。重复预测不会预先被删除以美化指标；
多出的预测计为 FP。文件级 Finding 不匹配行级标注。

## 数学定义

- Precision = `TP / (TP + FP)`。
- Recall = `TP / (TP + FN)`。
- False Discovery Rate（FDR）= `FP / (TP + FP)`。
- P95 = 全体测量样本排序后第 `ceil(0.95 * N)` 个耗时，按 1-based 索引取值。

当 `TP=3, FP=1, FN=2` 时，Precision=0.75、Recall=0.60、FDR=0.25。
耗时 1..20 的 P95=19。分母为零或空耗时集合返回 `null` 和解释，不能记作
100%。没有定义可枚举 TN，因此不计算 `FPR = FP / (FP + TN)`；负用例数
不能替代 TN。微平均总计之外还按 category/analyzer 分组。

## 墙钟、失败与覆盖

默认每个用例启动可终止的新 Node 进程。计时从输入序列化与调度前开始，
覆盖 AST/WASM 初始化、上下文、分析、归一化/去重、结果解析、匹配和核算。
这里**包含冷启动与 WASM 初始化**，不包含 Git 摄入、CLI 渲染或远端模型
请求。注入执行器时，其全部 await 工作在计时区间内，必须遵守 deadline。

成功、失败、timeout 和 truncated 样本全部进入主耗时分布；慢失败不会
被删除。失败没有预测时，其正标签计 FN。预热样本另列，不进入主质量/
延迟指标，但进入全部成本。当前配置重复 1 次、预热 0 次、单例超时 10 秒。
覆盖率是已分析变更行/总变更行；失败率、各状态耗时同时报告。

## Token 与成本

每个样本保留初次与重试的 usage，分别累计 input、output、cache read。
input 不重复包含 cache read；提供商若在 prompt 总量中包含缓存，要先在
适配器边界扣除。重试费用是总费用的子集，不能再加一遍。

标记 `provider`、`estimated`、`missing`、`not-applicable`；缺失计量保持
`null`，不能填 0。默认字符计算器 `ceil(UTF-16 length / 4)` 是启发式估算，
不保证中文/emoji 的模型 Token 上界，精确值依赖各提供商 tokenizer/usage。
确定性-only 的 usage 明确不适用且已知为 0，不是缺 telemetry。

价格表必须有版本、日期、币种和计价单位。当前
[prices.json](../benchmarks/prices.json) 只为本地 `none/deterministic` 定义
USD 零模型费用，**没有声称 GLM 或 OpenAI 当前线上价格**。每次费用、
每千行变更费用、测量/预热/总费用分别输出。测试用非零合成价格核对缓存/
重试计算。硬件、电力与 CI runner 成本不在模型 Token 费用中。

## 已归档结果

[corpus-v1.json](../benchmarks/results/corpus-v1.json) 是 2026-09-27 的历史
实测，30 个冷进程样本：TP=20、FP=0、FN=0，Precision=1、Recall=1、FDR=0，
平均 276.93 ms、P95 285.02 ms，coverage=1，failureRate=0，Token=0、USD=0。
这些成绩仅适用于合成回归库，不能外推生产质量、在线模型成本或实时延迟。

结果保留硬件/OS/Node、依赖版本、数据/配置/源码与锁文件 SHA-256、seed、
模型标识、重复次数与缓存状态。相同输入的质量指标可复现；耗时、时间戳
和改变过的源码 hash 会变化，不承诺逐字节相同的运行结果 JSON。
预先固定的 baseline 绑定数据/配置版本：Precision/Recall >=0.95、coverage
>=1、failureRate<=0、P95<=10,000 ms；不能看结果后调阈值。

```sh
pnpm run benchmark
pnpm run benchmark -- --fixture tests/benchmarks/fixtures/smoke
pnpm --silent run benchmark -- --fixture benchmarks/corpus/v1 --output .tmp/corpus.json
```

运行器只写一份 JSON 到 stdout；重定向时用 pnpm 的 `--silent` 避免脚本
横幅。baseline 通过/未通过/配置或执行故障分别返回 0/1/2。
源代码、数据集和开发运行器需要仓库 checkout，分发包只带已归档结果。
