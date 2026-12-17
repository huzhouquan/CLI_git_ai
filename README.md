# aigit
## 本次提交引入了什么风险？

v0.2.0 对同一文件连续变更段的两侧执行确定性分析。JSON 的 `risk` 区分 introduced、modified、uncertain、existing、resolved。纯删除和替换后消失的命中保留 base 证据。只有能确认的存量和已消除项默认不参与阈值阻断，显式规则仍优先。模型不能授予豁免。

目前存量匹配仅识别单行动态调用末尾增加行注释。移动、跨文件与重复命中不共享豁免。普通 Markdown 默认排除在覆盖分母外，严格要求全覆盖时仍报告不支持。内容相同的纯重命名、空文件等无文本修改会记录范围说明。详见[优化计划](docs/roadmap.md)。

aigit 是面向 TypeScript/TSX 的本地代码审查与 CI 门禁工具：从 Git Index 或不可变 PR commit 读取修改，构建 AST 作用域，运行确定性规则及可选语义分析，再由本地策略裁决。默认规则执行无外部网络请求、无模型 Token 消耗；配置语义分析后，选定的源码上下文会发送至指定模型提供商。

## 架构与工程职责

```mermaid
flowchart LR
  G[Git Index / PR base...head] --> I[Input Adapter: raw + patch + OID stream]
  I --> U[AST projection / ReviewUnitBuilder]
  U --> D[Deterministic Analyzer]
  U --> B[TokenBudgetPlanner: BFD]
  B --> L[SemanticReviewerPort / HTTP Adapter]
  D --> F[Normalize / Deduplicate Finding]
  L --> F
  F --> P[PolicyEngine + Coverage]
  P --> R[Text / JSON / SARIF Reporter]
  R --> E[ExitCodeMapper: 0 / 1 / 2]
```

App 编排、Engine 纯策略、Ports 契约与 Adapters 外部能力各司其职。Git OID 快照避免工作区脏状态污染；流读取限制与背压约束内存；Tree-sitter 原生对象在所有权 guard 内显式释放；UTF-16 / UTF-8 / 行列映射保证中文、emoji、CRLF 的坐标一致。模型只提供候选 Finding，门禁权留在本地。

## 快速开始

第一次使用请先阅读 [中文新手教程](docs/getting-started.md)：从环境准备开始，在独立练习仓库中体验阻断、修复和报告导出，再按需启用 AI。

要求 Node.js >=22、Git、pnpm 10.30.3；源码开发先安装并构建 WASM 资源。

```sh
pnpm install --frozen-lockfile
pnpm run build
git add src/example.ts
node dist/app/cli/main.js review --staged --format text
node dist/app/cli/main.js review --staged --format json > review.json
node dist/app/cli/main.js review --staged --format sarif > review.sarif
node dist/app/cli/main.js review --staged --debug-context --format json
node dist/app/cli/main.js review --staged --debug-changes --format json
```

`--debug-context` 展示原始 AST 闭包与 fallback；`--debug-changes` 展示 FileChange。两种 debug 模式不执行门禁，不能作为 CI 放行依据。普通 JSON 输出是 `schemaVersion: "1"` 的 ReviewResult；SARIF 为 2.1.0。支持 `--cwd <path>` 指定仓库，三种正常输出格式共用同一裁决。JSON/SARIF 只写 stdout，诊断写 stderr。

语义分析显式启用：

```sh
node --env-file=.env dist/app/cli/main.js review --staged --config config/ci-review.json --format text
```

复制 `.env.example` 为本地 `.env` 并设置密钥；CLI 本身不自动加载 dotenv。`config/ci-review.json` 的 `semantic.enabled=true`，预设为 GLM-4-Flash / 智谱兼容端点，按需要修改可信 JSON 中的 `semantic.baseURL/model`。该配置对软降级采用 fail-open；默认不指定配置时是确定性分析，默认覆盖率策略为 fail-closed。本地 staged 模式显式启用语义却缺少密钥时属于硬故障。不要将密钥写入 JSON 或提交 `.env`。

| 环境变量 | 读取者与用途 |
| --- | --- |
| OPENAI_API_KEY | CLI / 模型客户端：显式语义分析凭据 |
| NO_COLOR | 终端 reporter：禁用 ANSI |
| GITHUB_EVENT_NAME | PR 输入适配器：要求 pull_request |
| GITHUB_EVENT_PATH | PR 输入适配器：读取可信 Actions event 文件 |
| GITHUB_REPOSITORY | PR 输入适配器：校验目标仓库归属 |
| OPENAI_BASE_URL | 仅 scripts/smoke-glm4.ts 独立联调脚本读取；CLI 地址用 JSON 配置 |
| OPENAI_MODEL | 仅 scripts/smoke-glm4.ts 独立联调脚本读取；CLI 模型用 JSON 配置 |

## 门禁与退出码

| 退出码 | 含义 |
| --- | --- |
| 0 | PASS：无阻断项；软降级在 fail-open 且无其他阻断项时通过 |
| 1 | BLOCK：规则/严重性与置信度达到策略阈值，或覆盖率要求 / fail-closed 阻断 |
| 2 | TOOL_ERROR：Git、配置、认证、内部协议、取消、序列化或写出等硬故障；优先级高于阻断 |

默认严重性阈值 error、置信度阈值 0.8。ignoredRuleIds 豁免优先，blockedRuleIds 强制阻断不受严重性/置信度限制。`requireFullCoverage` 与 `onDegradation` 独立生效。FindingSchema 严格拒绝 `shouldBlock`；模型的 pass/control 字段不能裁决门禁。

## GitHub Actions 集成

模板：[.github/workflows/ai-gatekeeper.yml](.github/workflows/ai-gatekeeper.yml)。仅触发 pull_request；第三方 Action 固定完整 commit SHA；checkout 使用 fetch-depth: 0 与 persist-credentials: false。从 base SHA 构建可信工具，PR head 只作为数据读取。Fork/Dependabot 不注入模型 Secret、不使用共享依赖缓存；审查 job 仅 contents: read。

Actions 环境中使用不可变 SHA（此命令依赖 runner 提供的可信事件变量）：

```sh
node dist/app/cli/main.js review --base "$BASE_SHA" --head "$HEAD_SHA" --cwd pr-data --config config/ci-review.json --format sarif > aigit-report.sarif
```

仓库变量 `AIGIT_ENABLE_SEMANTIC=true` 显式启用可信 PR 的模型 Secret 注入；`AIGIT_UPLOAD_SARIF=true` 在仓库支持 Code Scanning 后启用独立发布 job，只有该 job 获得 security-events: write。SARIF artifact 即使阻断也保留；最终 `aigit gate` 等发布结束恢复原 0/1/2。Fork/缺密钥时跳过语义并记录 Coverage；CI 配置中的 fail-open 不会覆盖已有阻断 Finding。

Workflow Commands / PR Review 回填适配器已提供离线测试与权限降级，但模板目前输出 SARIF 与 Job Summary，PR Review 发布需显式集成。真实可信 PR / Fork PR Actions dry run 和 Code Scanning 导入仍待指定测试仓库验收；本项目记录的是模板离线验收。

## 基准结果与限制

Corpus v1：30 个合成 TypeScript 回归 fixture，20 正例、10 负例，含 base 删除；1 次重复、0 次预热、每例冷进程。2026-09-27 保存结果：

| 指标 | 结果 |
| --- | ---: |
| TP / FP / FN | 20 / 0 / 0 |
| Precision / Recall | 1.0 / 1.0 |
| False Discovery Rate | 0.0 |
| 平均墙钟 / P95 | 276.93 ms / 285.02 ms |
| Changed-line Coverage / 失败率 | 1.0 / 0.0 |
| 模型 Token / 模型费用 | 0 / USD 0 |

这些分数仅描述合成规则回归集。耗时包含进程冷启动、tsx 与 WASM 初始化，不是规则单次执行耗时，也不是生产检出率。Precision=TP/(TP+FP)，Recall=TP/(TP+FN)，FDR=FP/(TP+FP)；无明确 TN 时不报告 FPR。重复预测额外计 FP；失败/超时/截断计入耗时，零分母为 null。Token 与成本区分 provider、estimated、missing、not-applicable，缺失 usage 不填 0。

```sh
pnpm run benchmark -- --fixture tests/benchmarks/fixtures/smoke
pnpm run benchmark -- --fixture benchmarks/corpus/v1 --output benchmarks/results/corpus-v1.json
```

默认字符 TokenCounter 使用 ceil(UTF-16 code units / 4)，属启发式估算、不是精确 tokenizer 或可靠上界，非英语源码可能低估。精确分词应注入 TokenCounterPort。BFD 装箱不承诺全局最优。当前语法支持 .ts/.tsx/.mts/.cts；binary、submodule、unsupported language、超大 blob 等均有跳过或失败原因。被跳过文件不计入语义分析覆盖；多层 Coverage 的 analyzed 数量是并集，完整性同时考虑所需分析层，不能把并集误称完整语义覆盖。

确定性规则检查调试调用、注释 TODO/FIXME/HACK、动态执行 API 和凭据模式，只有实际变更行报告；不提供完整数据流/污点分析。回退词法扫描 confidence=0.6；并非所有同名局部绑定均能被语法判断排除。Base 删除 SARIF 结果省略物理位置，原 base 锚点保存到 properties；终端 Diff 与报告证据会脱敏。`--debug-context/--debug-changes` 是原始源码诊断输出，可能含源码敏感内容，避免上传。

## 文档、验证与分发

- [中文新手教程](docs/getting-started.md)
- [架构](docs/architecture.md) · [数据契约](docs/data-model.md) · [CI 边界](docs/ci-integration.md) · [Benchmark 口径](docs/benchmark.md)
- [3 分钟演示](docs/demo.md) · [面试答辩提纲](docs/interview.md) · [发布核验](docs/release.md)
- [保存的基准结果](benchmarks/results/corpus-v1.json) · [许可证](LICENSE) · [第三方许可](THIRD_PARTY_NOTICES.md)

```sh
pnpm run test
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run build
pnpm pack --pack-destination .tmp/release
```

包包含 dist JS / d.ts、三份 WASM 与上游许可证、README、LICENSE、专题文档、CI 配置和保存的指标。生产依赖需要单独安装；离线安装要求提前准备完整 pnpm 缓存与锁文件。源码 benchmark 使用 tsx 和未打包的源码 fixture，应在仓库运行。package.json 保持 private:true，当前核验生成本地 tarball，不进行 registry 发布。Windows 已实测；macOS/Linux 与真实 GitHub 平台验证见发布核验中的待验收项。

核心文件：[Git 流组装器](src/adapters/input/git/file-change-assembler.ts)、[坐标索引](src/engine/context/source-index.ts)、[Unit Builder](src/engine/context/review-unit-builder.ts)、[Token Planner](src/engine/budget/token-budget-planner.ts)、[PolicyEngine](src/engine/policy/policy-engine.ts)、[ExitCodeMapper](src/app/exit/local-exit-code-mapper.ts)。
