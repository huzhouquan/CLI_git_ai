# aigit 项目排查与优化建议报告

日期：2026-10-03（北京时间）。对象：当前工作区 `aigit@0.1.0`，包含已有未提交修改。

**修复进展（2026-10-05）：A01、A02 两项 P1 已修复并完成离线回归；43 个测试文件、1064 / 1064 通过。未新增依赖或付费服务，未调用真实模型 API。详见第 9 节。**

本次完成源码审查、离线测试和隔离复现，只新增这份报告，没有修复业务源码，也没有覆盖原有修改。

## 1. 总体判断

项目具有较好的工程基础：分层清晰，Git 输入采用不可变快照，AST 原生资源有显式生命周期管理，模型输出经过契约校验，门禁由本地策略决定，且已有较完整的离线测试。

按长期使用与 CI 接入的标准，当前最值得优化的是 **门禁可信度、输出脱敏一致性和结果可解释性**。现有测试全部通过，但额外边界验证仍发现错误放行、无文本变更误阻断、合法 Git 操作导致工具失败等问题。建议先解决这些问题，再扩展界面和审查能力。

项目当前是 CLI，没有网页或桌面图形界面。因此 UI 排查针对终端摘要、问题卡片、帮助、错误反馈和等待过程；HTML 查看器属于后续新增能力。

### 验证结果与范围

| 检查 | 本次结果 |
| --- | --- |
| TypeScript 类型检查 | 通过 |
| Biome lint / 格式检查 | 均通过，148 个文件，无自动修复 |
| 构建与 WASM 资源复制 | 通过 |
| 全套测试 | **42 个测试文件，1047 / 1047 通过** |
| CLI 体验验证 | 13 个离线场景，覆盖参数、配置、空 Index、Finding、豁免和 Markdown 修改 |
| 核心边界验证 | 4 个隔离 Git 场景，同时验证管线结果及构建后 CLI 退出码 |
| 安全边界验证 | 合成凭据、mock HTTP，验证跨格式脱敏、发送内容及响应体限制 |

环境：Windows，Node 24.18.0。验证命令如下：

```powershell
node node_modules/typescript/bin/tsc --project tsconfig.check.json --noEmit
node node_modules/@biomejs/biome/bin/biome lint .
node node_modules/@biomejs/biome/bin/biome format .
node node_modules/typescript/bin/tsc --project tsconfig.json
node scripts/copy-wasm.mjs
node node_modules/vitest/vitest.mjs run --maxWorkers=2
```

首轮默认并发沙箱测试发生 tsx 的 `uv_os_get_passwd ENOMEM`，以及一个 debug-context 集成测试 5 秒超时并伴随临时目录 EBUSY。在正常 Windows 用户环境、2 个 worker 下，完整套件通过。环境与并发同时改变，不能把首次超时归因于单个因素；这提示测试运行稳定性需要加强，不作为已确认的业务缺陷。

本次没有读取真实 `.env`，没有调用真实模型或 GitHub API，没有重新进行分发包验收，也没有验证真实 Code Scanning 导入、macOS/Linux 实机行为。构建和复现材料位于现有 `dist/` 及已忽略的 `.tmp/`。

## 2. 优先级总览

P1 表示应优先修复的可信度或敏感信息问题；P2 表示下一轮处理的正确性、体验及稳定性问题；P3 表示后续产品扩展。

| 编号 | 优先级 | 证据性质 | 建议 |
| --- | --- | --- | --- |
| A01 | **P1** | 已复现缺陷，2026-10-05 已修复 | 修复 AST 隐式降级仍报告完整覆盖、默认 PASS |
| A02 | **P1** | 已复现缺陷，2026-10-05 已修复 | 统一 SARIF / GitHub 与其他输出通道的敏感值脱敏 |
| A03 | P2 | 已复现缺陷 | 正确处理纯重命名、空文件等无文本 hunk 修改 |
| A04 | P2 | 已复现缺陷 | 修复原文件路径变为目录后的 raw / patch 匹配失败 |
| A05 | P2 | 已复现体验缺口 | 提供可定位、可处理的参数、配置和运行错误 |
| A06 | P2 | 已复现体验缺口 | 展示门禁原因与每条 Finding 的阻断 / 豁免状态 |
| A07 | P2 | 已复现边界缺口 | 为模型 HTTP 响应设置传输字节上限 |
| A08 | P2 | 安全增强 | 模型发送前清洗敏感值，并约束远程 HTTP 地址 |
| A09 | P2 | 功能增强 | 增加版本、配置校验、环境诊断、进度和运行统计 |
| A10 | P2 | 工程增强 | 独立质量 CI、真实平台验收及更有效的回归样本 |
| A11 | P3 | 产品扩展 | 本地 HTML 报告、细粒度抑制与更广审查范围 |

## 3. 已复现问题及修复建议

### A01：其他未修改区域的语法错误，可让新增危险调用通过

**P1，置信度高。** 同文件中保留已有错误函数，只修改另一段健康函数：

```typescript
function broken() {
  const = ; // 原先已有，未修改
}

function valid() {
  return eval(userInput); // 将原来的 return 1 改成这一行
}
```

实际结果：选中健康 function，`fallbackReason=null`，但没有 syntax；`dangerous-api-rule` 为 error、confidence=0.6；最终 **PASS、exit=0、coverage.complete=true、diagnostics=[]**。

原因：Builder 要求整棵树所有节点无错误才提供规则语法数据。无关区域的错误让健康作用域退化为词法扫描，置信度降为 0.6，但 Coverage 仅依据 scope 的 fallback 标记，未记录实际分析降级。默认 0.8 阈值使 Finding 不阻断，fail-closed 也无法发挥作用。

定位：`src/engine/context/review-unit-builder.ts:288`、`src/engine/analyzers/deterministic/scanner.ts:143`、`src/engine/coverage/coverage-tracker.ts:235`。

建议：按选定作用域内的健康节点判断 AST 规则可用性；确需词法扫描时，将实际分析方式与降级原因明确传入 Coverage。置信度、分析方式和覆盖状态应来自同一事实。

验收：无错误文件与“其他未修改函数有错误”的文件，新增相同危险调用应按相同有效策略处理；无法保持 AST 分析时，必须记录降级，默认 fail-closed 不得静默 PASS。

### A02：SARIF 没有继承从源码发现的敏感值

**P1，置信度高。** 源码含合成 `api_key` 赋值，普通 correctness Finding 消息引用其裸值。相同输入下，text / JSON 清洗成功，SARIF 保留裸值。

原因：`emitReviewReport` 已基于 result 与 changes 建立敏感值集合，但 SARIF 分支重新创建 Reporter，只传入预先指定的 knownSecrets；Reporter 只从结果发现秘密。消息中的裸值缺少赋值或凭据前缀特征，无法重新识别。

定位：`src/app/cli/report-output.ts:41`、`src/app/cli/report-output.ts:47`、`src/adapters/output/sarif/reporter.ts:40`。GitHub annotations / summary 也复现同类缺口，见 `src/adapters/output/github/annotations-reporter.ts:46`。

影响：CI 当前使用 SARIF，模型引用的源码敏感值可能进入 artifact 或 Code Scanning。GitHub 回填适配器目前尚未完成模板中的真实发布集成，应在接入前一起修复。本次没有使用或泄露真实凭据。

建议：所有 Reporter 共享基于完整输入发现的敏感值集合，或统一使用安全清洗后的结果。不能仅根据 ruleId 是否包含 secret/token 来决定脱敏。

验收：相同 result + changes 在 text、JSON、SARIF、annotations、summary 中均无合成秘密；覆盖普通规则消息引用凭据，以及消息、诊断、证据、标签等字段。

### A03：纯重命名和空文件被当成未审查，默认阻断

**P2，置信度高。** 纯 `git mv a.ts b.ts`，或新增空 `a.ts`，均出现 **0 findings、0 changed lines、coverage incomplete、BLOCK、exit=1**，原因是 unreviewed。

定位：`src/app/cli/debug-context.ts:40`、`src/engine/context/review-unit-builder.ts:132`、`src/engine/coverage/coverage-tracker.ts:329`。

原因：无 hunks 不创建 unit，Coverage 又要求分析层 visited，没有 unit 就会被记为未审查。

建议：显式分类“无需文本分析”的修改，检查其元数据并正确完成对应处理。纯改名、空文件、模式变化、跨语言改名、binary、submodule 要有各自语义，不能统一放行，也不能通过放宽全局 fail-closed 绕过。

验收：纯 TS 重命名和空 TS 文件不因不存在文本工作误阻断；mode-only 补独立用例。本次直接验证的是纯改名和空文件。

### A04：重命名后将原路径变为目录，合法修改触发 TOOL_ERROR

**P2，置信度高。** 将 `a.ts` 改名为 `b.ts`，再创建目录 `a.ts/` 和文件 `a.ts/c.ts`，全部暂存。实际抛出 `metadata-patch-mismatch: raw metadata has 1 files but patch has 2`，CLI exit=2。

定位：`src/adapters/input/git/staged-git-change-source.ts:102`、`src/adapters/input/git/staged-git-change-source.ts:117`、`src/adapters/input/git/file-change-assembler.ts:741`。

原因：按每条 raw 的 old/new path 获取 patch；literal pathspec 仍会递归匹配同名目录，因此 rename 的旧路径也选中新增后代文件。

建议：使用不会把目录后代混入单文件结果的方案，或整批读取后建立经校验的 raw / patch 映射，继续保留大小限制与 Index 一致性检查。不要简单忽略多余 patch，这可能漏审真正的修改。

验收：重命名、原路径复用、文件变目录及对应 PR 输入有集成测试；所有实际修改都保留，合法组合不再工具失败。

### A05：不同失败原因均变成泛化错误

**P2，已复现。** 无模式、`--format xml`、配置不存在、字段类型错误、显式启用 AI 缺 key，均 exit=2，并输出：

```text
Review failed: tool, configuration, analysis, or output error
```

定位：`src/app/cli/main.ts:38`、`src/app/cli/review-config.ts:35`、`src/app/cli/commands/review.ts:42`。

建议：采用安全的类型化错误，显示错误 code、字段/阶段和修复提示。例如 `semantic.enabled: expected boolean`、缺 key 时提示显式加载环境变量。保留退出码与 stderr 契约，避免直接回显任意异常、HTTP body 或配置内容。

验收：上述原因有不同且可操作的提示；包含合成秘密的错误输入不泄露其值。

### A06：终端没有解释门禁原因和 Finding 的实际策略状态

**P2，已复现。** 仅暂存 Markdown，text 显示 `GATE BLOCK`、`Findings: 0; blocking: 0` 和 `No findings.`，省略 fail-closed 原因。豁免 dangerous-api-rule 后，PASS 页面仍显示 ERROR 卡片，没有标记已豁免。

定位：`src/adapters/output/terminal/reporter.ts:88`、`src/adapters/output/terminal/reporter.ts:136`；现成数据在 decision.triggeredPolicies，契约见 `src/domain/gate-decision.ts:31`。

建议：摘要解释结果与原因；卡片标记 BLOCKING / NOTICE / IGNORED，并显示影响决策的 confidence。分别展示确定性与语义层覆盖，避免把分析数量的并集误解为完整 AI 覆盖。

建议摘要示意（未实现）：

```text
审查结果：BLOCK
阻断原因：覆盖不完整，当前策略 fail-closed
审查范围：Git 暂存区；TypeScript / TSX
确定性分析：完成 2 个文件；AI：未启用
发现：1 个警告，0 个阻断问题
跳过：README.md — 不支持的语言
下一步：检查审查适用范围和覆盖率策略
```

同时优化这些细节：

- 空 Index 明确显示“没有暂存修改，本次未审查任何文件”，保留现有退出语义，并提示 git status / git add。
- 默认规则 title 与 message 完全重复，且 remediation 为 null，见 `src/engine/analyzers/deterministic/rule.ts:48`。拆分标题、风险解释和修复建议；凭据问题提示撤销/轮换与安全配置。
- 提供摘要模式、按严重性与策略状态过滤，减少长报告阅读成本；显示过滤不能改变门禁结果。
- 保留已有文件/行号分组、两侧 diff、中文/emoji 折行、NO_COLOR、非 TTY 和 stdout/stderr 分离。

### A07：模型 HTTP 响应缺少传输层大小上限

**P2，已复现。** `response.text()` 先完整缓冲，后续模型 content 限制不能约束外层 envelope。Mock 在 maxCompletionTokens=1 时返回 **3,145,840 字节**合法 JSON，客户端完整消费、未取消，仍接受空 Findings。

定位：`src/adapters/llm/openai-compatible/client.ts:530`；部分错误体同样完整读取，见第 492 行。模型内容限制在 `src/adapters/llm/response-parser.ts:140`。

建议：按字节增量读取，达到上限立即取消 reader/请求，在 JSON.parse 前拒绝；成功体与需要解析的错误体均受限。超时与 provider 的 completion token 参数不能替代内存限制。

验收：覆盖无 Content-Length、分块超限、小 content / 大 envelope。此次证明缺少上限，没有模拟真正的内存耗尽。

## 4. 安全与功能增强建议

### A08：模型发送前清洗与安全地址配置

**P2，新增防护能力。** 离线捕获确认源码合成凭据进入请求 body。当前文档已说明 AI 会发送源码；这项建议旨在减少传输，不表示本次发送了真实秘密。

定位：`src/adapters/llm/prompt-safety.ts:166`、`src/engine/budget/token-budget-planner.ts:72`、`src/app/cli/review-pipeline.ts:48`。

建议：发送前清洗已识别敏感值，允许排除明确敏感路径，保持行号映射，并对清洗后的实际 payload 重新计算预算。增加发送计划预览，说明文件、范围、模型/端点、预算与清洗数量；当前 raw debug-context 不能代表最终发送计划。

客户端当前允许任意远程 HTTP，见 `src/adapters/llm/openai-compatible/config.ts:81`。建议远程默认要求 HTTPS，loopback 开发服务通过明确配置使用 HTTP。

规则强化：`src/engine/analyzers/deterministic/rules/secret-rule.ts:6` 通过未锚定的 example/fake/dummy 等子串过滤占位符。验证中结构匹配的合成凭据因包含该子串被过滤；建议匹配精确占位值/格式，并补高熵值偶然含占位词的反例。这不证明合成值是提供商真实有效的凭据。

### A09：版本、配置、环境和等待过程

**P2，功能增强。**

| 建议能力 | 用户价值 | 实现要求 |
| --- | --- | --- |
| `--version` | 问题反馈与归档确认版本；当前返回 unknown option / 2 | 使用单一版本来源 |
| `config validate` | 定位字段与预算组合错误 | 默认离线，输出安全字段诊断 |
| `doctor` | 排查 Git、WASM、Node 和凭据加载 | 不打印密钥，默认不请求网络 |
| `config init` | 降低手写 JSON 的成本 | 提供有说明的模板，保留用户已有文件 |
| 发送计划预览 | 检查选中、裁剪、跳过的语义批次 | 展示清洗后的信息，明确不执行门禁 |
| TTY 进度 | 模型等待时知道当前阶段与批次 | 仅 stderr；机器 stdout 保持纯净 |

进度缺口为静态确认：`TerminalReporter.progress` 存在（reporter.ts:200），CLI 未接入；管线逐批 await（review-pipeline.ts:100）。没有测量真实模型延迟。

客户端已返回 usage 和 latency，但管线没有保留，ReviewResult 也没有运行统计字段，见 `src/adapters/llm/openai-compatible/client.ts:251`、`src/domain/review-result.ts:7`。建议记录实际 usage、估算预算、耗时、重试与各分析层覆盖；未知 usage 保持未知。费用若展示，采用有版本和来源的价格配置。

获得真实统计后，再考虑客户端复用、有界并发与整个运行的时限；保持预算、取消和稳定输出顺序。

## 5. 工程、测试与发布

### A10：质量 CI 与有效回归

**P2，工程增强。** 当前 `.github/workflows/` 只有 AI Gatekeeper 模板，从可信 base 构建工具并审查 PR 数据；缺少独立运行 PR 版本 typecheck、lint、完整测试的工作流。保留现有信任边界，增加无模型 Secret、权限最小的质量 CI。

建议：

- 将 A01—A04、跨格式脱敏与 HTTP 上限加入必要回归，断言退出码、Coverage、原因和输出。
- 验证 Windows / Linux / macOS，以及最低 Node 22 与当前开发版本；分别保留 trusted PR、Fork PR、Code Scanning 的真实验收证据。
- Git 子进程密集的集成测试采用合理超时、可配置并发与可靠取消清理；临时目录清理可有界重试，避免 EBUSY 掩盖原始失败。
- 对关键门禁、输入与安全模块建立覆盖率门槛。`vitest.config.ts:8` 已有 coverage 配置，但没有 threshold；本次未生成覆盖率百分比，不能用测试数推断覆盖率。
- corpus 当前为 30 个合成例，20 正例、10 负例，1 次重复、0 次预热。满分仅证明这些规则回归样本通过；补独立标注真实修改、语法错误、路径转换、误报/漏报与降级样本，耗时增加重复并报告环境。
- 文档现状同步：`docs/release.md:58` 写当前 checkout 没有 `.git` 历史，而本次可读取提交 ab1c056。历史里程碑阶段隔离是否可独立验收仍需另行确认。

保留现有不可变 Git 输入、AST 资源归零验证、模型控制字段拒绝、输出失败返回 2、软降级不覆盖已有阻断等关键契约。

## 6. 后续产品方向

### A11：围绕结果阅读与团队接入扩展

**P3，尚未实现。**

| 方向 | 用户价值 | 进入条件 |
| --- | --- | --- |
| 本地 HTML 报告 | 按文件、严重性、阻断状态过滤，导航 diff 与跳过原因 | 先统一脱敏与策略解释；源码安全转义 |
| 细粒度抑制/基线 | 只豁免特定位置，记录理由与有效期 | 当前只有规则级忽略；需要稳定身份和审计记录 |
| 明确审查适用范围 | 支持文档、生成代码和混合语言项目 | 排除项透明记录，避免覆盖率虚高 |
| 本地 commit 对比 | 在 Actions 外审查选定提交 | 新增独立模式，保留当前 PR 事件验证契约 |
| 更多语言和更深规则 | 扩大实际使用范围和检出价值 | 选择有实际需求的一项，用独立样本证明表现 |

最直接的 UI 收益来自清晰摘要、可操作错误和结果导航。先稳定数据契约，再实现图形查看器。

## 7. 建议执行顺序与验收

1. **第一轮：可信度。** 修复 A01、A02，补回归，确认各正常输出格式裁决一致、脱敏一致。
2. **第二轮：常用操作与 UI。** 修复 A03、A04，完成 A05、A06，使工具失败、规则阻断、覆盖率阻断和无审查内容可区分。
3. **第三轮：模型与工程稳定性。** 完成响应上限、发送清洗、诊断、统计、独立质量 CI 和平台验收。
4. **第四轮：产品扩展。** 根据使用反馈选择 HTML 阅读器、细粒度抑制或更多审查范围。

每轮提供可复现的前后对比、必要回归、类型/lint/格式/构建检查，以及文档和未验证项说明。报告编写时修复尚未实施；后续完成状态见第 9 节。

## 8. 本次证据

材料位于已忽略目录，供本地复核，不属于正式测试套件，未提交 Git：

- CLI：[results.json](../.tmp/audit-ux/results.json)、[run.mjs](../.tmp/audit-ux/run.mjs)。
- 核心：[results.json](../.tmp/audit-core/results.json)、[probe.mjs](../.tmp/audit-core/probe.mjs)。
- 安全：[results.jsonl](../.tmp/audit-security/results.jsonl)、[probes.ts](../.tmp/audit-security/probes.ts)。

“已复现”指当前代码与隔离输入得到的结果；平台待验收、推测和新增能力建议没有写成生产事故。

## 9. P1 修复验收（2026-10-05）

- **A01 完成：** Builder 使用定位器已验证的健康作用域生成规则语法，不再由其他函数的错误丢弃 AST。原复现中的新增 eval 现在 confidence=1、BLOCK、exit=1；同一错误文件中的普通安全修改仍 PASS。确定性分析缺失 syntax 时明确记录 parse-fallback，默认 fail-closed 阻断；有效空 syntax 数组不降级，旧契约的语义审查仍兼容。
- **A02 完成：** SARIF 新增可选 fileChanges 参数，CLI 显式传入；GitHub annotations、summary 与 PR 评论发现敏感值时也纳入 base/target 快照和 hunks。普通模型 Finding 引用的合成凭据在 text、JSON、SARIF、workflow commands、summary、mock PR 评论与只读 fallback 中均被清洗，输入和原本门禁不变。
- **交付完整性：** `.gitignore` 的 coverage/ 会连同 src/engine/coverage 和 tests/engine/coverage 一起忽略，现改为 /coverage/，只排除根目录生成报告。已有覆盖率源码及测试现在可由 Git 记录；未执行 git add 或提交。
- **验证：** 新增 17 项回归；专项 7 文件、151 / 151，全量 43 文件、1064 / 1064。类型、lint、格式、构建及 git diff --check 通过。全量测试使用正常 Windows 用户环境和 2 个 worker，所有模型/PR 行为均为离线 mock。
- **成本与范围：** 没有安装或升级依赖、引入付费服务、执行真实模型/GitHub 请求。用户已有修改保留。P2/P3 及真实平台验收仍待后续处理。
