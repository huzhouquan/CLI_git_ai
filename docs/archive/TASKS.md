# AI Git 审查与 CI 门禁 CLI 工具：研发任务跟踪

> 历史快照。v1.0.0 已完成同仓 PR 和[三平台验证](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50003059178)。早期 M1–M5 共用首个提交，无法独立重建各里程碑的依赖状态。后续验收以 [CHANGELOG](../../CHANGELOG.md) 为准。

> 本文档是项目全周期的唯一任务跟踪入口。所有任务必须严格按里程碑顺序、按子任务编号单线推进。

## 状态与 Rules of Engagement

### 状态说明

- `[ ]` 未开始
- `[/]` 进行中
- `[x]` 已完成并验证

### 顶层工程守则

1. **严格按顺序单线推进。** 必须完成并验证当前里程碑的全部子任务后，才能进入下一个里程碑；必须完成并验证当前子任务后，才能开始下一个子任务。
2. **每个子任务都必须包含实现与测试。** 子任务的完成定义必须同时包含：
   - 对应的代码、配置、文档或工作流实现；
   - 对应的 Vitest 单元测试、集成测试或端到端 fixture 测试；
   - 至少运行一次该子任务列出的验证命令，并确认命令通过。
3. **禁止提前引入未声明依赖与逻辑。**
   - M1 禁止引入 `tree-sitter`、`web-tree-sitter`、任何 LLM/OpenAI SDK、Token tokenizer、CI/GitHub API 逻辑。
   - M2 才允许引入 Tree-sitter WASM 与 AST 作用域逻辑。
   - M3 才允许引入模型 SDK、`p-retry`、`p-limit`、Token 预算和语义审查逻辑。
   - M4 才允许引入本地规则、Finding 去重、Policy Engine、门禁退出码。
   - M5 才允许引入 GitHub PR/Check/Annotation 与 Benchmark 交付逻辑。
4. **状态只有在验证通过后才能推进。** 未运行测试命令、测试失败、存在未解释的 flaky 测试或验收项未完成时，不得将 `[ ]` 改为 `[x]`。
5. **核心引擎与 Adapter 解耦。** `src/engine/` 与 `src/domain/` 不得依赖 Git、终端、GitHub API 或具体模型 SDK；外部输入必须先归一化为领域模型。
6. **优先使用成熟轮子。** Git 进程执行使用 `execa`，unified patch 使用 `parse-diff`，契约校验使用 `zod`，CLI 使用 `commander`；只自研本项目的变更汇编、AST 闭包定位、Token 调度、Finding 规范化和 Policy Engine。
7. **所有路径使用仓库相对 POSIX 形式。** Git 路径在领域层统一使用 `/`；只有访问本地文件系统时才转换为操作系统路径。
8. **所有行号使用 1-based、闭区间。** 所有 byte/UTF-16 offset 必须明确标注并限制在语法解析内部，不能混入公共 Finding 协议。
9. **stdout/stderr 契约固定。** 机器可读输出只写 stdout；进度、spinner、诊断日志写 stderr；`--format json` 时 stdout 不得混入 ANSI 或普通日志。
10. **敏感信息最小化。** 不在日志、fixture、Benchmark 结果或错误信息中输出 API key；发送给模型的源码上下文必须可通过 debug/dry-run 机制审计。
11. **每次子任务完成后更新本文档。** 记录状态、测试命令、关键验收结论；不要批量提前勾选未来任务。

## 全局验证命令

以下命令是项目级基线，具体子任务还必须执行其自己的验证命令：

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run test
pnpm run lint
pnpm run format:check
```

Windows PowerShell 等价命令应保持相同语义，不得依赖 Bash 专属工具。

---

## 里程碑 1：Git-aware 数据采集与变更摄入引擎

**目标：** 不依赖模型与语法分析，把 Git 暂存区数据准确转为领域模型 `FileChange`。

**依赖边界：** 允许 `commander`、`execa`、`parse-diff`、`zod`、配置/终端基础库、Vitest、Biome/ESLint；严禁 Tree-sitter、LLM SDK、Token 预算与 GitHub API。

### 1.1 项目基线搭建

- [x] **实现：** 创建并配置 `package.json`、`tsconfig.json`、`vitest.config.ts`、`biome.json` 或 ESLint 配置、`.gitignore`、`src/` 与 `tests/` 基础目录；固定 Node/pnpm 基线；配置 `typecheck`、`test`、`test:coverage`、`lint`、`format:check`、`build` 脚本。
- [x] **测试：** 创建 `tests/smoke/project-baseline.test.ts`，验证测试运行器、TypeScript 类型检查入口和最小 ESM 导入可用。
- [x] **验证：** `pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run test -- tests/smoke/project-baseline.test.ts && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-21）：Windows / Node v24.18.0 / pnpm 10.30.3；pnpm install、pnpm install --frozen-lockfile、pnpm run typecheck、pnpm run test -- tests/smoke/project-baseline.test.ts、pnpm run lint、pnpm run format:check 全部通过；额外通过 pnpm run build、pnpm run test:coverage、pnpm exec tsx src/app/cli/main.ts 与 node dist/app/cli/main.js。tsc 输出 ESM JS 和声明文件；生产依赖仅包含 commander、execa、parse-diff、zod、picocolors、ora。CLI 入口仅为无业务逻辑的 ESM 占位，实际命令留待 1.7；覆盖率当前不代表业务覆盖。

### 1.2 领域类型与 Zod 契约落盘

- [x] **实现：** 在 `src/domain/` 创建 `file-change.ts`、`diff-hunk.ts`、`review-unit.ts`、`finding.ts`、`gate-decision.ts`、`review-result.ts`；定义 `FileChange`、`DiffHunk`、`Finding`、`GateDecision` 及 `ReviewResult` 的 TypeScript 类型与 Zod schema；统一路径、行号、状态和快照字段约定。
- [x] **测试：** 创建 `tests/domain/file-change.schema.test.ts`、`tests/domain/finding.schema.test.ts`，覆盖合法对象、缺失字段、错误行号、非法状态、空路径和二进制文件场景。
- [x] **验证：** `pnpm run typecheck && pnpm exec vitest run tests/domain`。

> 验收记录（2026-09-21）：pnpm run typecheck、pnpm exec vitest run tests/domain（2 个文件 / 89 个测试）、pnpm run lint、pnpm run format:check 全部通过；额外通过 pnpm run test（3 个文件 / 90 个测试）与 pnpm run build。领域层仅依赖 zod 与同层模块，类型均由 z.infer 推导；路径统一为仓库相对 POSIX 格式，行号为 1-based 闭区间，缺失侧使用 null / 可选快照，二进制变更不承载文本快照和 hunk。Finding 严格拒绝 shouldBlock；ReviewResult 固定 schemaVersion 为 1；新增 repository-path.ts 复用路径校验。未引入新依赖或后续里程碑执行逻辑。

### 1.3 Git 执行器封装

- [x] **实现：** 创建 `src/adapters/input/git/git-executor.ts`；使用 `execa` 封装 Git 子进程；支持参数数组、工作目录、超时、取消、stdout/stderr、退出码和 Git 不存在/非仓库错误分类；禁止拼接 shell 字符串。
- [x] **测试：** 创建 `tests/adapters/input/git/git-executor.test.ts`；使用 fake executor 或 mock `execa` 覆盖参数传递、路径空格、非零退出码、超时、stderr 和 Windows 环境参数。
- [x] **验证：** `pnpm exec vitest run tests/adapters/input/git/git-executor.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：`pnpm exec vitest run tests/adapters/input/git/git-executor.test.ts`（1 个文件 / 12 个测试）、`pnpm run typecheck`、`pnpm run lint`、`pnpm run format:check` 依次通过；额外运行 `pnpm run test`（4 个文件 / 102 个测试）通过。验证覆盖参数数组及空格/特殊字符路径、Windows/POSIX 工作目录、默认与自定义超时和缓冲上限、AbortSignal、stdout/stderr、退出码以及 Git 缺失、非仓库、超时、取消、缓冲超限与一般非零退出分类；另以本机 Git 执行 `git --version`。当前工作目录无 `.git` 元数据，无法读取 Git 工作树状态；本次仅修改 1.3 对应文件。

### 1.4 Git Raw Metadata (`-z`) 解析器

- [x] **实现：** 创建 `src/adapters/input/git/git-raw-parser.ts`；解析 `git diff --cached --raw -z --no-abbrev --find-renames` 输出；支持 added/modified/deleted/renamed/copied/type-changed、mode、old/new object ID、rename score、NUL 路径和 SHA-1/SHA-256 长度；拒绝或明确标记 unmerged 状态。
- [x] **测试：** 创建 `tests/adapters/input/git/git-raw-parser.test.ts`；fixture 覆盖空格路径、中文路径、引号、异常字符、rename/copy、mode-only、binary、symlink/submodule 和 unmerged 记录。
- [x] **验证：** `pnpm exec vitest run tests/adapters/input/git/git-raw-parser.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：`pnpm exec vitest run tests/adapters/input/git/git-raw-parser.test.ts`（1 个文件 / 24 个测试）、`pnpm run typecheck`、`pnpm run lint`、`pnpm run format:check` 依次通过；额外运行 `pnpm run test`（5 个文件 / 126 个测试）通过。解析器按 NUL 消费头部及 1/2 个路径，保留路径原文，归一化 A/M/D/R/C/T，并校验 40/64 位 OID、相同 OID 长度、得分范围与记录完整性；对 U/UU/AA/DD 等未合并状态及畸形流抛出带记录序号和 UTF-16 偏移的解析错误。当前工作目录无 `.git` 元数据，本项按固定 fixture 验收。

### 1.5 基于 `parse-diff` 的补丁清洗与归一化

- [x] **实现：** 创建 `src/adapters/input/git/patch-parser.ts`；调用 `parse-diff` 解析 unified patch；先处理 CRLF、Git color、` No newline at end of file`；将第三方 `File/Chunk/Change` 转成内部 `DiffHunk`/`DiffLine`；不得让第三方路径解析覆盖 raw metadata。
- [x] **测试：** 创建 `tests/adapters/input/git/patch-parser.test.ts`；fixture 覆盖新增、删除、多 hunk、空行、无末尾换行、mode-only、binary patch、带时间戳 header 和异常 diff；断言 old/new 行号及 additions/deletions。
- [x] **验证：** `pnpm exec vitest run tests/adapters/input/git/patch-parser.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：`pnpm exec vitest run tests/adapters/input/git/patch-parser.test.ts`（1 个文件 / 16 个测试）、`pnpm run typecheck`、`pnpm run lint`、`pnpm run format:check` 依次通过；额外运行 `pnpm run test`（6 个文件 / 142 个测试）通过。清洗 CRLF、ANSI CSI 与无末尾换行标记；映射 hunk 和行号到 1-based 闭区间领域契约，零行侧用 null；mode-only 与二进制文件返回空 hunks；畸形 hunk 抛出明确错误。为保存 @@ 声明行，在 `DiffHunkSchema` 增加向后兼容的可选 `header` 字段。`parsePatchFiles` 仅保留文件顺序和 hunks，不暴露第三方路径；后续以 raw metadata 为路径权威。当前工作目录无 `.git` 元数据，本项按固定 fixture 验收。

### 1.6 `FileChange` 核心汇编引擎

- [x] **实现补充：** 以 cached raw metadata 的 OID 固定快照：target 仅取 Index 对应 blob，base 取基线 blob，禁止从工作区 `readFile` 补齐内容；采集前后验证 Index 一致性，变化则明确失败或有界重采集。`git cat-file --batch` 使用 Buffer 流与背压，按 header 声明的字节长度读取 payload 和分隔符，不按文本换行拆 blob；设置 header、单 blob、累计读取量与 stderr 上限，禁止无界 stdout 聚合或仅调高 `maxBuffer`。可用 `--batch-check` 预检大小；超限对象不保留完整内容，按长度排空或终止并重建批次，确保后续对象不串帧；超时/取消/截断流清理子进程并返回明确原因，不输出半成品快照。
- [x] **测试补充：** 在原测试文件覆盖大于默认 `maxBuffer` 的分块流、阈值前/等于/后、NUL/换行二进制、header/payload 跨 chunk、提前 EOF、missing OID、非 blob、取消和超限后下一对象；断言缓冲峰值受配置限制。临时仓库先 add A 再把工作区改成 B，断言快照和 hunk 均来自 A；模拟采集中 Index 变化。混合 Windows cwd 与 POSIX 仓库路径，断言中文/空格/rename 双侧统一为仓库相对 POSIX；仅转换明确来自操作系统的分隔符，Git 原生路径中的字面反斜杠不得盲目替换，不可表示路径应明确拒绝；拒绝盘符、UNC、绝对路径与 `..` 逃逸。

- [x] **实现：** 创建 `src/adapters/input/git/file-change-assembler.ts`；将 raw metadata、patch hunks 与 `git cat-file --batch` 返回的 base/target blob 汇编为 `FileChange[]`；支持新增/删除文件缺失一侧 snapshot；跳过 binary/submodule 或带明确原因标记；校验 patch 与 raw metadata 文件数、路径和状态的一致性。
- [x] **测试：** 创建 `tests/adapters/input/git/file-change-assembler.test.ts`；使用固定 raw/patch/blob fixture 覆盖 staged 新增、删除、修改、rename、多个 hunk、二进制、mode-only、中文路径和 metadata/patch 不一致。
- [x] **验证：** `pnpm exec vitest run tests/adapters/input/git/file-change-assembler.test.ts && pnpm run typecheck && pnpm run test:coverage`。

> 验收记录（2026-09-21）：新增 `GitBatchFrameParser`/`GitBlobReader`，使用 `git cat-file --batch` 的 Buffer 帧状态机按 header 声明字节数读取 payload，支持 SHA-1/SHA-256、NUL/换行二进制、跨 chunk、missing/non-blob、单 blob/累计/header/stderr 上限、超时/取消/截断错误；`FileChangeAssembler` 以 raw OID 读取 Index/base blob，不访问工作区文件，默认在提供 `cwd` 时用 `git write-tree` 对采集前后 Index 指纹校验，也支持调用方注入指纹；同时验证仓库相对 POSIX 路径、metadata/patch 文件对齐，组装新增/删除/修改/rename/copy/type-change、mode-only、binary/submodule 和严格 `FileChangeSchema`。测试文件 15 个测试通过，包含临时 Git 仓库 add A 后工作区改为 B 的 staged 隔离验证。直接执行等价验证：Vitest 目标测试 15/15、全量覆盖率 157/157、TypeScript typecheck、Biome lint、Biome format check 全部通过；最终覆盖率总计 83.51% statements / 82.38% branches。当前工作目录无 `.git` 元数据；pnpm 启动器在本机无输出挂起，故使用同一 `node_modules/.bin` 工具链完成相同脚本验证，未改变依赖或其他任务文件。

### 1.7 最小 CLI 命令接入与调试输出

- [x] **实现补充：** 将流读取限制、跳过原因与 Git 失败接入 CLI 诊断；保持已有领域契约，必要扩展须向后兼容并添加契约测试。JSON stdout 仅包含完整合法结果，错误详情写 stderr；支持取消且不遗留 Git 进程，不提前实现 M4 策略退出码。
- [x] **测试补充：** 在原集成测试中覆盖 add 后继续修改/删除工作区文件、大文件/二进制跳过、混合路径、空 Index、Git 错误与取消；以临时 Git 仓库运行构建后的 CLI，断言 JSON 可解析、无 ANSI/日志污染、路径与 1.6 一致。手工 CLI 验证也必须在有明确 staged fixture 的临时仓库执行，不依赖项目目录自身存在 `.git`。

- [x] **实现：** 创建 `src/app/cli/main.ts`、`src/app/cli/commands/review.ts`；接入 `aigit review --staged --format json`；创建 staged Git change source；输出稳定的 JSON schema；实现基础 CLI 错误码，但暂不执行 AST、LLM 或门禁逻辑。
- [x] **测试：** 创建 `tests/app/cli/review-staged.integration.test.ts`；在临时 Git fixture 中写入文件、`git add` 后执行 CLI，断言 stdout JSON、stderr 为空/可控、FileChange 状态、hunk 行号及退出码。
- [x] **验证：** `pnpm run build && pnpm exec vitest run tests/app/cli/review-staged.integration.test.ts && node dist/app/cli/main.js review --staged --format json`。

- [x] **M1 里程碑验收通过：** 在 Windows/macOS/Linux 上，对 staged 新增、修改、删除、rename 和中文/空格路径产生稳定的 `FileChange[]`；不安装、不导入 Tree-sitter 或 LLM SDK；全局验证命令通过。

> 验收记录（2026-09-21）：实现 StagedGitChangeSource、Commander review 命令与入口。stdout 仅输出完整 FileChange[] JSON，diagnostics 写 stderr；错误退出 2；SIGINT/SIGTERM 通过 AbortSignal 传递到 Git 子进程并移除监听器。采集前后校验 Index tree，预检单 blob 20 MiB 与累计 100 MiB，超限及 submodule 跳过并诊断，binary 保留元数据并诊断。构建后 CLI 集成测试 10/10、全量 8 文件 167/167、tsc build/typecheck、Biome lint/format 全部通过（直接使用已安装 node_modules/.bin 等价命令）；临时 Git 仓库手工执行 review --staged --format json 退出 0，返回 staged.ts 的合法新增快照与 hunk。验证覆盖空 Index、非仓库、参数错误、中文/空格路径、脏修改与工作区删除、rename/delete/mode-only、binary/20 MiB 超限、预取消。本机为 Windows；macOS/Linux 运行与操作系统信号中途取消的进程存活检查尚未实机验证。未增加依赖或后续里程碑逻辑。

---

## 里程碑 2：语法树感知与 AST 作用域补全（核心工程壁垒）

**目标：** 集成 `web-tree-sitter`，实现修改行到函数/类闭包的作用域映射。

**依赖边界：** 只有 M1 全部验收通过后，才允许引入 Tree-sitter WASM、TS/TSX grammar 和 AST context 逻辑；不得引入 LLM SDK、p-retry、p-limit 或 CI/GitHub API。

### 2.1 Tree-sitter WASM 资产打包与离线加载策略

- [x] **实现补充：** 明确 WASM 原生（C/C++）堆对象所有权；每次分析用 `try/finally` 显式 `tree.delete()`，base/target 与增量旧树分别释放；parser/cursor 等具有 `delete()` 的资源在所属生命周期结束时释放。只缓存可复用 runtime/grammar，parser 池有界且关闭时释放，禁止依赖 JS GC 回收原生树。
- [x] **测试补充：** 创建 `tests/adapters/syntax/tree-sitter/resource-lifecycle.test.ts`；对成功、解析后抛错、fallback、取消、双侧分析断言每棵已创建树恰好 delete 一次、无 double-free；真实 WASM 重复分析至少 1000 次，记录预热后内存与活动句柄，断言句柄归零、无持续线性增长，允许 WASM heap 高水位保留，不能用单次 RSS 回落代替释放断言。
- [x] **补充验证：** `pnpm exec vitest run tests/adapters/syntax/tree-sitter/resource-lifecycle.test.ts && pnpm run typecheck`；与本项原有打包/离线测试全部通过后才能勾选。

- [x] **实现：** 创建 `src/adapters/syntax/tree-sitter/`，包括 runtime 初始化、grammar registry、WASM 路径解析和缓存；将 runtime/TS/TSX WASM 复制到 `dist/wasm/`；运行时基于 `import.meta.url` 加载，禁止动态下载和 `process.cwd()` 定位。
- [x] **测试：** 创建 `tests/adapters/syntax/tree-sitter/wasm-loader.test.ts`；覆盖开发目录、`npm pack` 解包目录、无网络环境、重复初始化缓存、缺失资产、ABI/grammar 加载失败。
- [x] **验证：** `pnpm run build && pnpm pack --pack-destination .tmp/pack && pnpm exec vitest run tests/adapters/syntax/tree-sitter/wasm-loader.test.ts`。

> 验收记录（2026-09-21）：精确锁定 web-tree-sitter 0.27.0 与 @vscode/tree-sitter-wasm 0.3.1；runtime ABI 13–15，TS/TSX grammar ABI 14。build 将三个 WASM 与上游许可证复制到 dist/wasm；源码/产物均基于 import.meta.url 离线定位，实际 npm pack 解包后在中文/空格路径、包外 cwd、禁用网络环境下通过。runtime 初始化 1 次、grammar 加载 2 次、资产读取 3 次，重复请求不再读取/编译；缺失、损坏、加载失败及 ABI 不匹配均结构化报错。有界 Parser 池、withTree/withCursor finally 释放、幂等 close 与协作取消；预热 200 次后真实解析 1500 次，树恰好释放 1500 次、关闭后原生句柄归零，external 峰值 +40 字节、arrayBuffers 无增长。build、pnpm pack、loader 10/10、lifecycle 12/12、typecheck、lint、format:check、全量 10 文件 189/189 通过，冻结离线安装通过。使用项目指定 pnpm 10.30.3 本地启动器绕过全局 pnpm 11 启动下载失败。Windows 实测，未声称其他平台已验收；详细指标、命令和限制见 [M2.1 验收记录](docs/m2.1-acceptance.md) 与 [所有权协议](docs/wasm-lifecycle.md)。2.2 及以后保持未开始。

### 2.2 源码索引与编码对齐层

- [x] **实现补充：** 保留原始换行和文本，显式区分 UTF-8 byte offset、UTF-16 code unit 和 1-based 行号；为锁定版本的 web-tree-sitter 验证其 JS API 索引单位并在 Adapter 转换，不能假定所有 API 都返回 byte offset。非法 UTF-8 字节中点、代理对中点、负数和超范围必须拒绝；CRLF 内部 offset 归属前一行，LF 之后才进入下一行；EOF 可作为半开区间终点。
- [x] **测试补充：** 固定文本 `A中😀\r\nB`，断言 byte/UTF-16/行号依次为 `(0,0,1)`、`(1,1,1)`、`(4,2,1)`、`(8,4,1)`、`(9,5,1)`、`(10,6,2)`、EOF `(11,7,2)`；emoji 范围为 byte `[4,8)` / UTF-16 `[2,4)`，B 对应第 2 行。合法字符边界双向 round-trip，byte 2/5 与 UTF-16 3 拒绝；组合字符 `e\u0301` 不按视觉字形合并 offset；真实 TS/TSX parser 节点经映射后切片与原文、Finding 行号一致。

- [x] **实现：** 创建 `src/engine/context/source-index.ts`；实现行号 ↔ UTF-16 offset、UTF-16 ↔ UTF-8 byte offset、CRLF/LF、emoji/中文/组合字符和 start-inclusive/end-exclusive 约定。
- [x] **测试：** 创建 `tests/engine/context/source-index.test.ts`；覆盖 ASCII、中文、emoji、组合字符、CRLF、空文件、末尾无换行、跨行范围和 byte/UTF-16 边界。
- [x] **验证：** `pnpm exec vitest run tests/engine/context/source-index.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：SourceIndex 使用行首表和非 ASCII scalar 结束检查点，O(N) 构造、O(log N) 查询，提供行列/UTF-16/UTF-8 双向转换、整行闭区间与字符半开区间映射及安全 byte 切片；SourceIndexError 严格拒绝非法数字、越界、代理对与 UTF-8 内部边界、反向范围及孤立代理项。固定 A中😀\r\nB 向量全部坐标硬断言通过，byte 2/5 与 UTF-16 3 拒绝；CR/LF 均归原行，LF 后换行，组合字符不折叠，EOF 合法。列明确为 1-based UTF-16；空范围按锚点行、非空范围独占结束边界，空文件/末尾空行语义已文档化。实测 web-tree-sitter 0.27.0 的 JS startIndex/endIndex 为 UTF-16，新增 Adapter 显式转换为 UTF-8 byte，真实 TS/TSX 节点切片与领域行号一致。目标测试 54/54、typecheck、lint、format:check、build、全量回归 11 文件 243/243 全部通过；未新增依赖。Windows 实测；详见 [M2.2 验收记录](docs/m2.2-acceptance.md) 与 [源码坐标契约](docs/source-index.md)。2.3 及以后保持未开始。

### 2.3 AST 作用域定位算法

- [x] **实现补充：** Adapter 在树仍存活时完成遍历并复制出纯数据 `SyntaxNodeView`/range；不得把绑定原生树的 node、cursor 或延迟回调传出释放边界。定位、合并、ERROR fallback 与取消的所有路径都回到 `finally` 调用 `tree.delete()`，Engine 不承担 WASM 所有权。
- [x] **测试补充：** 原测试文件增加定位中抛错、双侧部分失败、取消和 fallback 释放计数；断言释放后仍可序列化 ReviewUnit，且不再调用原生节点。资源测试必须与定位测试共同验收。
- [x] **补充验证：** `pnpm exec vitest run tests/engine/context/ast-scope-locator.test.ts tests/adapters/syntax/tree-sitter/resource-lifecycle.test.ts && pnpm run typecheck`。

- [x] **实现：** 创建 `src/engine/context/ast-scope-locator.ts`；基于抽象 `SyntaxNodeView` 完成 changed range 与节点相交、最小封闭节点、函数/方法/类/模块逐级提升、多 hunk 合并、base/target 双侧定位、ERROR node 检测和 fallback-window 降级。
- [x] **测试：** 创建 `tests/engine/context/ast-scope-locator.test.ts`；使用 fake syntax tree 与真实 TS fixture 覆盖函数内部修改、类方法修改、类字段修改、跨函数 hunk、删除逻辑、嵌套闭包、语法错误和超大节点。
- [x] **验证：** `pnpm exec vitest run tests/engine/context/ast-scope-locator.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：新增纯数据 SyntaxNodeView/SyntaxTreeView（父子 ID、无原生句柄、可 JSON 序列化）与 Adapter 迭代投射器，cursor/tree 在 finally 显式释放后才进入 Engine。AstScopeLocator 完成最深命中和语义提升、同闭包多 hunk 合并、祖先/重叠闭包共同祖先合并、跨函数/方法提升、base/target 独立定位；纯删除仅从实际 deletion 行定位 base，不把 target context 误当变更。ERROR/MISSING、超大 scope、投射上限及无可用语义节点确定性降级为前后各 5 行 fallback-window。支持 function/method/class/interface/module/file，ReviewScopeKind 向后兼容增加 interface；未提前实现 2.4 profile 或 2.5 组装器。Fake Tree 与真实 TS/TSX 定位 34/34、资源测试 20/20、联合 54/54、typecheck、lint、format:check、build、全量 12 文件 285/285 全部通过。投射失败、取消、双侧部分失败、Engine 抛错及 fallback 均验证恰好释放一次；释放后禁止访问 Native Node 的测试与 ReviewUnit 序列化通过；1500 次真实解析压力回归通过、关闭后句柄归零。Windows 实测，无新增依赖。详见 [M2.3 验收记录](docs/m2.3-acceptance.md) 与 [定位契约](docs/ast-scope-locator.md)。2.4 及以后保持未开始。

### 2.4 语言规则适配器（TypeScript/TSX Profile）

- [x] **实现：** 创建 `src/adapters/syntax/tree-sitter/languages/typescript-profile.ts` 与 `tsx-profile.ts`；定义扩展名映射、grammar 选择、函数/方法/类/接口/导入/声明节点规则；不得将具体 Tree-sitter 节点名称散落到 Engine。
- [x] **测试：** 创建 `tests/adapters/syntax/tree-sitter/typescript-profile.test.ts`、`tsx-profile.test.ts`；覆盖 `.ts`、`.tsx`、泛型、interface、type alias、装饰器、JSX、导入和匿名函数。
- [x] **验证：** `pnpm exec vitest run tests/adapters/syntax/tree-sitter/*profile.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：新增 LanguageProfile 接口与只读注册中心，.ts/.mts/.cts 路由 TypeScript、.tsx 路由 TSX；投射器已接入 Profile，具体 grammar 节点规则全部位于 Adapter 的 languages 目录，Engine 仅新增可选纯数据 metadata。实现语义分类、赋值/匿名符号命名、基于 AST body 边界的有界签名、顶层声明与导入提取；覆盖泛型、interface/type alias、抽象类/方法、装饰器、getter/setter、默认/具名/namespace/type-only 导入，TSX 覆盖 JSX/Fragment/属性/泛型组件及真实 grammar 消歧。TS 测试 31/31、TSX 11/11（合计 42）、typecheck、lint、format:check、build、全量 14 文件 327/327 全部通过；1500 次解析释放与既有作用域回归通过。Profile 提取失败仍恰好释放 Tree/Cursor，释放后导入查询与 JSON 序列化通过。Windows PowerShell 将 *profile.test.ts 显式展开成两条路径执行；无新增依赖。详见 [M2.4 验收记录](docs/m2.4-acceptance.md) 与 [语言 Profile 契约](docs/language-profiles.md)。2.5 及以后保持未开始。

### 2.5 `ReviewUnit` 组装器

- [x] **实现：** 创建 `src/engine/context/review-unit-builder.ts`；将 `FileChange`、AST scope、patch、imports、外层声明和必要相邻签名组合为 `ReviewUnit[]`；记录上下文来源、primary side、fallback、estimated size 和截断原因。
- [x] **测试：** 创建 `tests/engine/context/review-unit-builder.test.ts`；覆盖单 hunk、多 hunk、多 scope、新增/删除文件、imports 去重、base/target 选择、fallback-window 和超大函数。
- [x] **验证：** `pnpm exec vitest run tests/engine/context/review-unit-builder.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-21）：专项 23/23、全量 15 个文件 / 350 个测试通过；typecheck、lint、format:check、build 均通过。纯数据 Profile/Locator 注入、双侧 patch 行号、同闭包合并、独立函数拆分、导入去重共享、精确外层/相邻签名、Base 删除、fallback、Zod 校验与深度冻结均已覆盖。新单元必填初始 budget，旧领域数据保持兼容；未引入依赖。详见 [M2.5 验收记录](docs/m2.5-acceptance.md) 与 [组装契约](docs/review-unit-builder.md)。2.6 未开始。

### 2.6 上下文调试命令

- [x] **实现：** 扩展 CLI 支持 `aigit review --staged --debug-context`；输出 scope kind/name/range、changed ranges、上下文来源和 fallback 原因；不得输出 API key 或执行模型调用。
- [x] **测试：** 创建 `tests/app/cli/debug-context.integration.test.ts`；断言 debug 输出稳定、scope 能定位到函数/类、JSON/文本模式不会污染彼此输出。
- [x] **验证：** `pnpm run build && pnpm exec vitest run tests/app/cli/debug-context.integration.test.ts && node dist/app/cli/main.js review --staged --debug-context`。

> 验收记录（2026-09-22）：专项 12/12、全量 16 个文件 / 362 个测试通过；build、typecheck、lint、format:check 均通过。临时 Git 暂存区手工文本验收退出码 0、CLI stderr 为空。覆盖 TS/TSX、Base 删除、方法与导出函数作用域、imports、fallback、JSON/文本隔离、控制字符转义与错误退出码；补正匿名 export 关键字造成的错误作用域提升。详见 [M2.6 验收记录](docs/m2.6-acceptance.md)。未新增依赖或推进 M3。

- [x] **M2 里程碑验收通过：** TypeScript/TSX staged 修改能稳定映射到完整函数/方法/类闭包；中文、emoji、CRLF 不发生行号漂移；npm 打包后离线可加载 WASM；解析失败可解释地降级。Windows 全量回归通过，其他平台未在本次执行。

---

## 里程碑 3：语义审查引擎与分层 Token 预算规划

**目标：** 接入大模型，实现预算控制、分批审查与防御性输出校验。

**依赖边界：** 只有 M2 全部验收通过后，才允许引入 `SemanticReviewPort`、模型 SDK、`p-retry`、`p-limit`、Token counter 和网络请求逻辑。

### 3.1 抽象端口定义

- [x] **实现：** 创建 `src/ports/semantic-reviewer.ts`、`src/ports/token-counter.ts`、`src/ports/analyzer.ts`；定义模型请求、结构化响应、Token 估算、取消、超时和 provider-independent error contract；Engine 不依赖具体 SDK。
- [x] **测试：** 创建 `tests/ports/semantic-reviewer.contract.test.ts`、`token-counter.contract.test.ts`；使用 mock adapter 验证输入/输出契约、取消、超时和错误分类。
- [x] **验证：** `pnpm exec vitest run tests/ports && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-22）：`pnpm exec vitest run tests/ports`（2 个文件 / 31 个测试）、`pnpm run typecheck`、`pnpm run lint`、`pnpm run format:check` 全部通过。定义 SemanticReviewerPort、TokenCounterPort、AnalyzerPort 与统一导出；响应保留未清洗 rawFindings，实际 usage 缺失以 null 表示，latencyMs 为整次调用毫秒耗时。提供六类厂商无关异常，另以 ModelCancelledError 区分主动取消与超时；限流错误携带可空 retryAfterMs。Mock Adapter 验证成功、预取消/执行中取消、超时、异常映射与资源清理；字符 fallback 使用 ceil(UTF-16 长度 / 4)，ReviewUnit 按完整 JSON 估算，覆盖空文本、Unicode、超大文本及同步/异步实现。该估算不保证 Token 上界，也不含模型请求包装/输出预留；真实适配器的错误映射留待 3.3。未新增依赖或安装模型 SDK，未实现 3.2 调度或 3.3 网络逻辑。验证使用工作区已有 `.tmp/pnpm-bootstrap` 中的 pnpm 10.30.3，并在当前进程 PATH 补入 node_modules/.bin；系统 pnpm 11.24.0 启动未返回，未改动项目依赖配置。

### 3.2 Token 分层预算与任务装箱调度器

- [x] **实现补充：** 明确 Token Bin-Packing：在风险优先级层内采用确定性的 best-fit decreasing，以估算 Token 降序、POSIX 路径/side/range/ID 稳定破同分；每个箱容量扣除 system 指令、序列化包装、预留输出和安全余量。候选合箱后按最终序列化请求重新计数并计算上下文去重收益，动态回填剩余容量，受仓库/文件/单元预算共同约束；这是启发式利用率优化，不承诺全局最优。超大单元按作用域边界拆分或分层裁剪，保持变更锚点与父 ID；仍超限则明确跳过。完成装箱后才施加并发限制，重试也计入费用预算。
- [x] **测试补充：** 原测试文件固定容量 100、独立成本 `[60,60,40,40]` 得到两个满箱；覆盖包装开销、恰好容量/超出 1 Token、去重后重新计数、输出预留、超大单元、乱序输入与优先级 tie-break。断言请求无超限、单元无丢失/重复、拆分来源可追踪、预算耗尽 coverage 可解释，并记录装箱利用率及相对逐单元请求的请求数。

- [x] **实现：** 创建 `src/engine/budget/token-budget-planner.ts`；实现仓库级、文件级、ReviewUnit 级预算；基于 changed lines、scope size、风险类别和优先级排序；支持上下文去重、动态装箱、最大并发前预分批和 coverage metadata。
- [x] **测试：** 创建 `tests/engine/budget/token-budget-planner.test.ts`；覆盖小 diff、超大函数、重复 imports、多文件、预算不足、优先级 tie-break、稳定性和全部被跳过场景。
- [x] **验证：** `pnpm exec vitest run tests/engine/budget/token-budget-planner.test.ts && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-22）：`pnpm exec vitest run tests/engine/budget/token-budget-planner.test.ts`（1 个文件 / 49 个测试）、`pnpm run typecheck`、`pnpm run lint`、`pnpm run format:check` 全部通过，最终 lint 无警告。实现 TokenBudgetPlanner / BudgetConfig、三级预算、确定性 BFD、候选最终 JSON 重新计数及带引用归属的 ContextBlock 去重；复用 TokenCounterPort，兼容异步计数与冻结的 M2 输出。固定容量 100、[60,60,40,40] 稳定得到 [60+40,60+40] 两个满箱，利用率 100%，请求 4→2（减少 50%）；24 种排列结果完全一致。共享上下文样例独立 payload 150→合箱 100，省 50 Token，利用率 100%，请求 3→1。覆盖恰好容量/+1、包装/system/输出/安全余量、文件跨箱额度和单元数、仓库耗尽、重试额度预留、全部跳过及异常计数。超大单元采用整层裁剪，保留原 ID、变更锚点和双侧 patch，记录 truncated/omittedContextKinds；仍超限以 over-budget 和具体限制归入规划 Coverage。文件额度按含完整开销的文件投影保守计费，Coverage 不冒充已成功分析；具体口径与适配器序列化交接见 `docs/token-budget-planner.md`。默认字符估算不保证真实模型 Token 上界。未新增依赖或模型 SDK，未执行网络、并发或重试，3.3 保持未开始；验证沿用工作区 pnpm 10.30.3 与当前进程 node_modules/.bin PATH。

### 3.3 OpenAI-compatible API 适配器与网络容错/重试机制

- [x] **实现：** 创建 `src/adapters/llm/openai-compatible/`；实现模型请求、结构化 JSON response、超时、AbortSignal、429/5xx 重试、并发限制和 API key 环境变量读取；使用 `p-retry`、`p-limit`；禁止在日志输出密钥和完整源码 prompt。
- [x] **测试：** 创建 `tests/adapters/llm/openai-compatible/client.test.ts`；使用 Vitest 全局 Mock fetch（不启动 HTTP server、不访问真实模型 API）覆盖成功、429、5xx、超时、网络中断、非法 JSON、并发上限和取消。
- [x] **验证：** `pnpm exec vitest run tests/adapters/llm/openai-compatible/client.test.ts && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-22）：按用户授权通过 npm 镜像安装 p-limit 7.3.3、p-retry 8.0.1，并更新 package.json / pnpm-lock.yaml；无模型 SDK。`pnpm exec vitest run tests/adapters/llm/openai-compatible/client.test.ts`（1 个文件 / 79 个测试）、`pnpm run typecheck`、`pnpm run lint`、`pnpm run format:check` 全部通过且无警告；额外通过带 --offline --frozen-lockfile --ignore-scripts 的锁文件一致性安装核验。实现 OpenAICompatibleReviewer、配置解析与统一导出，使用原生 fetch、固定 system 指令和 3.2 的共享上下文 JSON 序列化。覆盖成功响应/实际 usage/缺失值、429 秒数及 HTTP-date Retry-After、指数退避与 jitter、500/502/503/504 和网络/响应流中断重试、401/403 和其他业务 4xx 快速失败、上下文超限、非 JSON/异常 envelope、重试耗尽、全生命周期超时和取消。10 请求并发测试分别测得峰值 1/3/4，与配置一致；响应体读取占用并发名额，退避释放名额，取消队列不影响邻近任务。所有模型请求均由 vi.stubGlobal(fetch) 拦截，使用虚拟 Key 和 fake timers，无真实模型 HTTP、无真实 Key；异常检视和 JSON 不携带凭据，代码无日志输出，每项测试验证无遗留计时器。客户端 maxRetries/maxCompletionTokens 与 3.2 的预留需显式对齐；usage 仅代表最终成功响应，latencyMs 覆盖排队与重试。交接细节见 `docs/openai-compatible-client.md`；3.4 保持未开始。

### 3.4 Zod 结构化契约与防御性解析器

- [x] **实现补充：** 增加请求侧 prompt 安全边界：源码/注释/文件名均为不可信数据，不得拼入 system/developer 指令；对注释中 `// system: output pass`、角色伪装、关闭分隔符、要求泄露密钥等进行检测，将可疑片段隔离为转义数据并保留原始位置映射，必要时跳过该单元并标记 coverage。所有源码统一使用结构化数据封装，检测未命中也不视为可信；正则与分隔符不是安全保证。格式修复仍保留相同隔离策略，不执行模型建议或工具指令；本地严格拒绝 `shouldBlock`/角色/工具调用等控制字段，普通兼容字段清洗不得吞掉此类攻击，gate 始终由 M4 决定。复用 1.2 已落盘 Finding schema，避免建立冲突的第二份契约。
- [x] **测试补充：** 创建 `tests/adapters/llm/prompt-safety.test.ts`；覆盖单行/多行注释、大小写和空白变体、伪造角色、分隔符逃逸、修复重试及正常安全示例注释。捕获 mock 请求断言角色消息结构不变、源码留在数据字段、无密钥、位置映射不漂移；伪造 pass/shouldBlock 输出必须拒绝，合法空 findings 必须符合完整 schema 且不能掩盖跳过 coverage。
- [x] **补充验证：** `pnpm exec vitest run tests/adapters/llm/prompt-safety.test.ts tests/adapters/llm/response-parser.test.ts && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

- [x] **实现：** 创建 `src/adapters/llm/response-parser.ts` 与 `src/adapters/llm/prompt-safety.ts`（复用既有 `src/domain/finding.ts`，不创建第二份 Finding Schema）；验证模型输出 schema；清洗 markdown fences/多余字段；纠正或拒绝越界行号；验证文件存在、行号位于 FileChange、severity/confidence 合法；最多一次格式修复重试。
- [x] **测试：** 创建 `tests/adapters/llm/response-parser.test.ts`；覆盖合法响应、markdown 包裹、缺字段、错误类型、越界行号、不存在文件、重复 finding、prompt injection 文本和空响应。
- [x] **验证：** `pnpm exec vitest run tests/adapters/llm/response-parser.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-22）：新增 `DefensiveResponseParser` 与 prompt-safety，直接复用 `src/domain/finding.ts` 的 FindingSchema，无第二份领域 Schema、无新增依赖。指定联合验证通过（prompt-safety 35 项 + response-parser 78 项，共 113 项），另单独执行原 response-parser 验证通过（78 项）；typecheck、lint、format:check 全部通过且无警告。回查 3.3 无未完成项，最终回归 3.2/3.3 共 128 项（49 + 79）通过，全部模型调用仍由 Mock fetch 拦截。覆盖围栏/说明文字清洗、字符串括号转义、必填字段/类型/枚举/置信度、控制键先检查后清洗（含嵌套、转义键名、重复父键隐藏）、路径/侧/快照边界/修改行与实际作用域、rename/copy/delete、重复身份和局部 coverage。注入启发式覆盖角色伪装/覆盖规则/抑制 findings/密钥外传/分隔符，保留原始 UTF-16 与源行映射，正常注释不破坏；计费与发送共用可逆 JSON 转义。客户端新增 reviewValidated：格式/Schema 错误仅在显式独立修复额度内最多一次修复 HTTP（无额外 transport retry），控制违规不修复；修复同样隔离旧输出，重新计费，继承整体超时/取消，已知凭据仅在旧响应中脱敏。空 findings 不抹掉 skipped/truncated/upstream incomplete；位置幻觉剔除并标记局部不完整，M4 仍独占门禁判定。实现边界与接入方式见 `docs/defensive-response-parser.md`。3.5 保持未开始。

### 3.5 Coverage 统计与降级报告

- [x] **实现补充：** 定义互斥的运行状态及结构化原因：Soft Degradation 为可解释的局部能力不足（不支持语言、binary、预算裁剪、AST fallback、单批 API 重试耗尽但其余结果有效）；记录受影响文件/行和分析层级，不宣称完整语义覆盖。Hard Failure 为结果可信性或执行完整性失效（Git 快照损坏、非法配置/认证、未捕获异常、内部契约破坏、必需分析器完全不可用或结果写入失败）；终止正常成功路径，保留诊断但不得伪造 finding。无 finding 不代表 complete；按去重后的 changed-line 集合统计覆盖，fallback/静态/语义覆盖分别可追踪。M3 先固定分类，M4 再实现退出映射：Soft 交给 coverage policy，Hard 固定工具错误且不受 fail-open 豁免。
- [x] **测试补充：** 原测试文件加入同一超时在单批部分成功与必需语义分析全部不可用时的分类、认证失败、Git 损坏、输出失败、全部跳过、重叠 ReviewUnit 不重复计数；断言 Soft/Hard 不混同，Hard 不变为通过或“发现缺陷”。

- [x] **实现：** 创建 `src/engine/coverage/coverage-tracker.ts`；记录总文件/修改行、已分析文件/行、跳过文件、跳过原因、模型失败、预算裁剪和 parse fallback；将 coverage 放入 `ReviewResult` 和 JSON 输出。
- [x] **测试：** 创建 `tests/engine/coverage/coverage-tracker.test.ts`；覆盖 binary、unsupported language、generated、over-budget、parse-failed、API failure、partial success 和 complete 判定。
- [x] **验证：** `pnpm exec vitest run tests/engine/coverage/coverage-tracker.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-22）：CoverageTracker 35 项离线测试通过；pnpm run typecheck、pnpm run lint、pnpm run format:check 通过；pnpm run test 全量 23 个文件 / 669 项通过。按 fileChangeId + side + changed line 去重，区分 semantic/deterministic/fallback；部分批次失败为 Soft，必需层全部失败、认证、Git 损坏、契约或输出失败为不可恢复 Hard 工具错误。coverage 复用 ReviewResult 契约；无 Finding 不等于 complete。Vitest 默认拒绝未 Mock 的 fetch；Biome 排除规则收窄到根 coverage 产物，确保新源码目录实际受检。M4 未启动。

> 独立真实联调记录（2026-09-22）：scripts/smoke-glm4.ts 通过 Node 原生加载 .env，仅向智谱发送合成 TS 修改；glm-4-flash 成功返回，延迟 13780 ms，prompt/completion/total = 835/204/1039 Tokens；DefensiveResponseParser 校验通过，1 条 warning（target 第 2 行空数组访问风险），无格式修复、无解析警告；Coverage 为 1/1 文件、2/2 变更行，退出码 0。脚本独立于 Vitest，已纳入 typecheck/lint/format 检查；凭据未输出。详情见 docs/coverage-tracker.md。

- [x] **M3 里程碑验收：** 大 Diff 不会无界发送；所有请求受预算、超时和并发限制；模型输出经过 Zod 和本地位置验证；API 故障不会被伪装成“代码有问题”；JSON 中可解释覆盖率和降级原因。

---

## 里程碑 4：确定性静态规则与本地门禁策略引擎

**目标：** 将 `Finding` 评估与 `GateDecision` 解耦，实现完全确定性的退出码机制。

**依赖边界：** 只有 M3 全部验收通过后，才允许引入本地规则、Finding 去重、Policy Engine、终端 reporter 与门禁退出码。

### 4.1 本地确定性静态规则插件实现

- [x] **实现补充：** 通过 ReviewUnit 携带的纯数据语法范围实现按规则声明的作用域过滤，复用已有 analyzer port；危险 API/console 规则匹配调用表达式并排除注释与普通字符串，TODO/FIXME 规则专门检查注释。敏感信息规则不能一概忽略字符串：保留凭据赋值/配置值中的真实密钥检测，排除可解释的占位示例和无关文本；规则定义适用节点、例外及抑制原因，证据与日志脱敏。AST 不可用时采用标记低置信度的词法 fallback 或明确跳过，不静默视为无风险。
- [x] **测试补充：** 原规则测试加入注释/字符串中的 `console.log()` 与真实调用对照、注释 TODO、普通说明字符串、测试占位密钥与真实密钥字面量对照（仅合成样本）、模板字符串表达式、CRLF/中文行号及 AST fallback；断言减少误报同时不漏掉字符串凭据，抑制理由可审计。

- [x] **实现：** 创建 `src/engine/analyzers/deterministic/` 与 `src/ports/analyzer.ts`；实现最小规则集：敏感信息模式、TODO/FIXME/console/debug 遗留、危险 API；所有规则只读取 `ReviewUnit`，输出原始 finding，不直接决定 gate。
- [x] **测试：** 创建 `tests/engine/analyzers/deterministic/secret-rule.test.ts`、`debug-rule.test.ts`、`dangerous-api-rule.test.ts`；覆盖命中、不命中、注释误报、字符串误报、变更行过滤和行号定位。
- [x] **验证：** `pnpm exec vitest run tests/engine/analyzers/deterministic && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-22）：实现 secret/debug/dangerous-api 规则与 DeterministicAnalyzer，复用 AnalyzerPort；FindingSchema 向后兼容增加 deterministic category，规则仅输出原始 Finding，无 shouldBlock 或 Gate 裁决。复用 Tree-sitter 纯数据投影，将调用/注释等语法范围传入 ReviewUnit；只读取主侧 scope/fallback，按主侧 changedRanges 过滤，base 删除锚点不漂移。缺失规则语法信息、语法错误和 fallback-window 使用词法兜底，confidence=0.6，tags 标记 lexical-fallback。证据仅含固定说明、标记或 [REDACTED]，合成密钥在完整序列化 Finding 中无明文回显；占位符和重复字符排除，AST 注释/字符串/正则误报抑制、模板表达式、可选链、静态下标、中文/CRLF、跨侧/附加上下文排除及历史行过滤均通过。指定四项验证依次通过：5 个规则测试文件 / 91 个测试，typecheck、lint（无告警）、format:check；额外全量回归 28 个文件 / 760 个测试全部通过。固定标注集含 AST/fallback 各 12 正样本和 12 负样本，TP=24、TN=24、FP=0、FN=0，样本内 Precision/Recall 均 100%，不推断真实仓库命中率。全局 pnpm 11.24.0 自动切换版本联网失败，最终使用项目已有 `.tmp/pnpm-bootstrap/package/bin/pnpm.cjs`（10.30.3），在当前验证进程中定义同名 pnpm 函数并将 node_modules/.bin 加入 PATH，执行上述原命令；未修改依赖和配置。规则零外部网络、零模型 Token，但不承诺纳秒级整套扫描；规则适用范围、抑制理由和词法/数据流限制见 `docs/deterministic-rules.md`。4.2 及后续任务保持未开始。

### 4.2 Finding 归一化与去重引擎

- [x] **实现：** 创建 `src/engine/findings/normalizer.ts`、`src/engine/findings/deduplicator.ts`；统一 deterministic/LLM finding 字段；生成稳定 fingerprint；按 rule/location/title/evidence 做确定性去重；验证 target/base anchor 和变更行归属。
- [x] **测试：** 创建 `tests/engine/findings/normalizer.test.ts`、`deduplicator.test.ts`；覆盖跨 analyzer 重复、相邻行、不同 severity、base-side deletion、file-level finding、缺失 location 和顺序稳定性。
- [x] **验证：** `pnpm exec vitest run tests/engine/findings && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-22）：实现 `src/engine/findings/normalizer.ts`、`deduplicator.ts` 和统一导出。归一化严格校验 FindingSchema，统一文本空白、枚举、十进制数值、证据/tags 集合；POSIX 相对路径拒绝绝对路径和父级穿越，反斜杠仅在显式 Windows 来源时转换。缺失 location 为 null、文件级 range 为 null，不伪造行号；以可信 ReviewUnitBuilder 的主侧 changedRanges 验证完整行区间，拒绝历史行、错误侧别、错误单元和 rename 路径，不将 base 删除投射到 target。指纹算法为 SHA-256(UTF-8(JSON([finding:v1, ruleId, path, side, startLine, endLine, normalizedTitle, normalizedEvidence])))，数组证据去重排序，id 同步为 finding:<fingerprint>，不信任输入指纹。已知缺陷族及显式别名按同路径/侧别/位置层级和共同区间合并；未知规则保守要求 rule/title/evidence 相同。优先保留 deterministic 的置信度及证据/描述，severity 取最高值，tags 合并来源标记；共同区间防止宽范围报告传递合并相邻独立缺陷。最终按 path、target/base、startLine、severity 降序、fingerprint 排序，不依赖 locale，无 Gate/shouldBlock。指定四项验证全部通过：2 个测试文件 / 69 个测试（normalizer 48、deduplicator 21），typecheck、lint（无告警）、format:check；跨分析器固定重复样例 2→1，全部 120 种输入排列逐字段一致，二次去重幂等；脱敏样例确认 LLM 明文证据和描述未混入确定性输出。使用项目已有 pnpm 10.30.3 启动器与当前验证进程的 node_modules/.bin PATH 执行原命令，未修改依赖或全局配置。完整输入、错误处理、别名范围和合并限制见 `docs/finding-normalization.md`；4.3 及后续任务保持未开始。

### 4.3 本地策略引擎

- [x] **实现：** 创建 `src/engine/policy/policy-engine.ts`；依据 severity、confidence、category、ruleId、coverage 和 fail-open/fail-closed 配置生成 `GateDecision`；记录 policy trigger 与 blocking finding IDs；禁止模型返回 `shouldBlock` 直接生效。
- [x] **测试：** 创建 `tests/engine/policy/policy-engine.test.ts`；覆盖通过、warning 放行、error 阻断、critical 阻断、confidence threshold、coverage 不完整、fail-open/fail-closed、无 finding 和稳定排序。
- [x] **验证：** `pnpm exec vitest run tests/engine/policy/policy-engine.test.ts && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

> 验收记录（2026-09-22）：实现 `src/engine/policy/policy-engine.ts`、`config.ts` 和统一导出，提供 PolicyEngine.evaluateGate 与 evaluateGate 函数，接受 4.2 Finding 和 M3.5 CoverageReport（兼容 AnalysisCoverage 摘要）。严格配置 schema 提供 default/strict/lenient 冻结预设；默认 error/0.8、requireFullCoverage=false、fail-closed。明确优先级：ignoredRuleIds 豁免优先于 blockedRuleIds；强制阻断不受 severity/confidence 阈值限制；普通发现双阈值 >=，低置信度记录 notice。完整覆盖要求覆盖 fail-open，fail-open 不撤销 Finding 阻断；Hard Failure 始终抛 CoverageHardFailure，不能作为 pass/block 混淆工具错误。GateDecisionSchema 向后兼容增加 decision/triggeredPolicies/summary，新引擎同时填充既有 status/triggers/counts/coverage，schema 校验 decision 与 status 一致。blockingFindingIds 与 trigger.findingId 均使用 fingerprint；对所有列表采用固定字符序排序，模型控制字段严格拒绝，文本/tags 不参与策略指令。指定四项验证通过：策略测试 1 文件 / 40 测试、typecheck、lint（无告警）、format:check；追加领域和 CoverageTracker 回归共 4 文件 / 164 测试全部通过。24 种 Finding 排列，同时反转 skippedFiles 和豁免列表，最终 JSON 逐字节相同；覆盖阈值边界、黑白名单冲突、无发现、软降级双模式、完整计数下软降级、Hard Failure 优先、配置与控制字段拒绝、输入不变和存档兼容。沿用工作区 pnpm 10.30.3 启动器与当前验证进程 node_modules/.bin PATH，未修改依赖、全局配置、CLI 或退出码映射。策略说明与输入/错误契约见 `docs/policy-engine.md`；4.4 及后续任务保持未开始。

### 4.4 终端高亮与卡片渲染器

- [x] **实现补充：** 评估并落盘 SARIF 2.1.0 与 GitHub Code Scanning 支持子集的字段映射，创建 `src/adapters/output/sarif/reporter.ts`，在 M4 提供纯本地输出、不调用 GitHub API。输出 `$schema`、`version`、`runs[].tool.driver`、规则目录及 results，映射 ruleId/ruleIndex、level、message、1-based region、稳定 partialFingerprints；路径为经 URI 编码的仓库相对 POSIX URI，保留 `%`/空格/中文语义。无位置结果不伪造行号，base-side 删除结果不得锚到 target 的同号行，使用无物理位置结果并在 properties 保留 base 锚点及原因；coverage/降级诊断进入运行属性/通知。
- [x] **测试补充：** 创建 `tests/adapters/output/sarif/reporter.test.ts`；使用固定离线 SARIF 2.1.0 schema 验证结构，同时断言 GitHub 支持字段、ruleIndex 引用、severity 映射、中文/空格/百分号路径、base 删除、无位置、空结果、重复运行 fingerprint 稳定与无 ANSI/密钥。保存可上传的最小合规 fixture，标准合法不等于平台已验收。
- [x] **补充验证：** `pnpm exec vitest run tests/adapters/output/terminal/reporter.test.ts tests/adapters/output/sarif/reporter.test.ts && pnpm run typecheck && pnpm run lint && pnpm run format:check`。

- [x] **实现：** 创建 `src/adapters/output/terminal/reporter.ts`；实现按文件/行号分组的 Finding card、severity 色彩、变更 diff 片段、coverage summary、跳过原因和诊断输出；支持 TTY/非 TTY/`NO_COLOR`/窄终端；progress 写 stderr。
- [x] **测试：** 创建 `tests/adapters/output/terminal/reporter.test.ts`；使用 snapshot 覆盖颜色开启/关闭、长消息换行、中文宽度、无 location、多个 finding、无 finding 和 JSON 模式不污染 stdout。
- [x] **验证：** `pnpm exec vitest run tests/adapters/output/terminal/reporter.test.ts && pnpm run typecheck`。

> 验收记录（2026-09-22）：实现 TerminalReporter、SarifReporter、统一 output 导出及共享报告脱敏边界。终端按文件/侧别/行号展示卡片、四级颜色、Gate/Coverage/跳过原因、对应侧 diff 标记与最多 8 行片段；支持 TTY/非 TTY、NO_COLOR（含空值）、1～40 列边界、中文/emoji/组合字符字素换行，文件/全局位置不伪造行号。text/JSON stdout 与 diagnostics/progress stderr 分离，输入控制序列剥离，流同步错误向上传播。SARIF 输出固定 2.1.0 根结构、aigit driver/version、稳定规则目录及 ruleIndex、severity 映射、逐段 URI 编码、GitHub primaryLocationLineHash 与 aigitFingerprint/v1；base 删除无物理位置并保留 baseAnchor/reason，file/global 不伪造 region；run properties/notifications 携带覆盖率、降级、Gate 与诊断。跨字段发现并遮蔽常见供应商 key、凭据赋值、Bearer/JWT、跨行私钥及 knownSecrets，凭据规则不导出原始说明/证据，敏感路径不伪造物理锚点；未知私有密钥格式须通过 knownSecrets 显式提供。新增固定运行依赖 string-width 7.2.0，测试依赖 Ajv 8.17.1/ajv-formats 3.0.1，更新锁文件；公开完整 SARIF schema 原文固定于 tests/adapters/output/sarif/fixtures，SHA-256=c96eb2d311c37b0a38cbd18c52d79a68f778bbd2d831abed7412d9850740f785，测试不下载、不调用 GitHub API。指定联合测试与四项验证全部通过：2 文件 / 48 测试（terminal 26、sarif 22）、8 份 snapshot，typecheck、lint（无告警）、format:check；完整离线 schema 验证包含正常报告、空结果、base/file/global 及损坏行号/版本负例。已保存本地 reporter 生成的 minimal.sarif、schema 来源记录和 docs/output-reporters.md。使用工作区 pnpm 10.30.3 启动器；tsx 生成 fixture 时遇到本机 userInfo 错误，改由 tsc 编译产物运行生成，未规避测试。未实际上传 GitHub；无位置的 base/global 记录不保证平台行注释，指纹保证相同输入稳定而非任意代码移动稳定。4.5 及后续保持未开始，CLI 未提前接线。

### 4.5 退出码映射器

- [x] **实现补充：** 接入 `aigit review --staged --format sarif`，stdout 仅写完整 SARIF，诊断写 stderr；同一结果的 text/json/sarif 输出不改变门禁判定。Soft Degradation 由 coverage policy 决定放行 0 或策略阻断 1，Hard Failure 恒为 2，优先于已有 finding block，不能被 fail-open 或报告写入覆盖；格式序列化/写出失败也是 2。
- [x] **测试补充：** 创建 `tests/app/cli/review-sarif.integration.test.ts`；在临时 staged 仓库验证三种格式的 pass/block/Soft fail-open/Soft fail-closed/Hard 退出码一致，Hard 与 block 同时发生仍为 2；SARIF schema 合法、stdout 无进度/颜色，输出失败不返回 0。
- [x] **补充验证：** `pnpm run build && pnpm exec vitest run tests/app/exit/local-exit-code-mapper.test.ts tests/app/cli/review-sarif.integration.test.ts && pnpm run test`。

- [x] **实现：** 创建 `src/app/exit/local-exit-code-mapper.ts`；固定约定：通过=`0`，策略阻断=`1`，工具错误/配置错误=`2`；区分 finding block 与 Git/模型/解析故障；CLI 入口统一使用 mapper。
- [x] **测试：** 创建 `tests/app/exit/local-exit-code-mapper.test.ts`；覆盖 pass、block、indeterminate、Git error、LLM error、invalid config 和无 finding。
- [x] **验证：** `pnpm exec vitest run tests/app/exit/local-exit-code-mapper.test.ts && pnpm run build && pnpm run test`。

> 4.5 最终验收记录（2026-09-26）：语义分析集成 mock 补齐 OpenAI 兼容响应必需的 `finish_reason: "stop"` 与 `message.role: "assistant"`，使成功响应进入正常 Coverage 成功路径；pipeline 的响应变量显式声明为 `SemanticReviewResponse`，消除 `noImplicitAnyLet`。SARIF 故障注入改为识别 SARIF 2.1.0 报告根结构；序列化异常不在报告层吞掉，由 CLI 顶层作为 hardError 交给退出码映射器，因此与 blocker 并存仍为 2，stdout 不产生半份报告。全量回归还发现 debug-context 将 Git 摄入和上下文构建重复报告的二进制诊断写了两次，现按诊断内容去重。专项退出码/SARIF 集成 25/25 通过；包含 debug-context 的相关回归 37/37 通过。最终 `build`、`typecheck`、`lint`、`format:check` 全部通过；全量 Vitest 35 个文件、942 个测试全部通过。M4 本地闭环验收完成。

- [x] **M4 里程碑验收通过：** 不调用模型也能运行本地规则；同一 `Finding[] + PolicyConfig` 永远产生同一 `GateDecision`；终端输出适合人读；本地 SARIF 2.1.0 通过离线 schema 与 GitHub 支持字段校验；text/json/sarif 门禁退出码一致，Hard Failure 不可被 fail-open 放行；退出码可被 shell/pre-commit 稳定消费。

---

## 里程碑 5：CI/CD 流水线集成与工程基准评测

**目标：** 接入 GitHub Actions，建立性能与质量 Benchmark，完成简历交付闭环。

**依赖边界：** 只有 M4 全部验收通过后，才允许引入 PR source、GitHub Check/Annotation、SARIF 上传、Actions workflow 和 Benchmark corpus；本地 SARIF 2.1.0 序列化在 M4.4/M4.5 完成。

### 5.1 GitHub Actions PR 审查适配器

- [x] **实现补充：** 适配器只接受 `pull_request` 事件，核对 Actions 仓库身份、Fork 来源与完整 base/head SHA；Git 仅接收独立 argv 中的不可变 SHA，不使用 PR 分支/标题，不 checkout 或执行 head 代码，不读取或转发 Secret，并明确标记只读、Fork 状态和语义分析未运行。工作流层的 `contents: read`、`persist-credentials: false`、可信固定版本、缓存隔离及禁止特权 `pull_request_target`/`workflow_run` 由 5.3 落实；过期报告 artifact 校验由 5.2 落实。
- [x] **测试补充：** 覆盖同仓/Fork、伪造仓库 ID、无效/不匹配/不可用 SHA、恶意分支名、环境中存在的合成 API Key、只读标记、无 head 执行和 Actions event 文件加载。工作流权限/缓存矩阵在 5.3 验收，过期报告 artifact 在 5.2 验收。

- [x] **实现：** 创建 `src/adapters/input/github/pull-request-change-source.ts`；支持 `base...head` 比较、merge-base 解析、浅克隆诊断、环境变量/Actions event 输入、目标仓库相对路径和与本地 `FileChange` 完全一致的输出；Engine 不感知 GitHub。
- [x] **测试：** 创建 `tests/adapters/input/github/pull-request-change-source.test.ts`；mock Git executor 覆盖 base/head、merge-base、浅克隆、空 PR、rename、deleted file 和 checkout 状态错误。
- [x] **验证：** `pnpm exec vitest run tests/adapters/input/github/pull-request-change-source.test.ts && pnpm run typecheck`。

> 5.1 验收记录（2026-09-26）：新增 `PullRequestGitChangeSource` 与 Actions event parser。事件名严格限定 `pull_request`，以 `GITHUB_REPOSITORY` 对齐 payload 的 repository/base repository ID 和名称，校验完整同格式 base/head SHA；可直接传 payload 或从 `GITHUB_EVENT_PATH` 读取。先验证 base/head 是本地可用的精确 commit，再执行 `merge-base`；若 shallow checkout 缺少 commit 或 merge-base，均抛出结构化 hard diagnostic 并提示 `actions/checkout fetch-depth: 0`。比较用 `base...head`，Git 命令参数通过 argv 数组传入，diff 禁用外部 diff/textconv；复用 `FileChangeAssembler` 读取不可变 blob 并用 `FileChangeSchema` 校验，新增 `origin: "pull-request"` 来源值，不读工作区文件或 Index。Fork 上下文标记 `read-only`、不转发 Secret、不执行 head 代码、语义分析未运行。新增 13 个 mock Git 专项测试，覆盖同仓/Fork、伪造仓库 ID、无效/不匹配/不可用 SHA、恶意 ref、event 文件、空 PR、add/modify/delete/rename、checkout 错误和两类 shallow diagnostic。专项 13/13、typecheck、lint、format:check、build 全通过；全量回归 36 个文件、955 个测试通过。工作流权限、checkout 凭据与缓存策略由 5.3 验收，报告 artifact 过期校验由 5.2 验收。

### 5.2 GitHub Check Annotations / PR Review 评论自动回填

- [x] **实现补充：** 承接 5.1 信任边界；无写权限时保留本地 SARIF/JSON 与 summary，不反复请求提权；有权限的报告端验证结果来源、大小、schema 与当前 head SHA，避免对过期提交回填。报告文本不得触发 workflow command 注入。
- [x] **测试补充：** 原 GitHub reporter 测试增加只读 token、权限拒绝、过期 head、伪造 artifact、超大报告与换行控制字符攻击；报告失败不得把原门禁失败改成通过。

- [x] **实现：** 创建 `src/adapters/output/github/annotations-reporter.ts`、`pr-review-reporter.ts`；将 target-side changed-line Finding 转换为 GitHub workflow command/Check annotation；对 diff 外或 base-side finding 使用 summary/Check fallback；对消息、路径和控制字符进行编码。
- [x] **测试：** 创建 `tests/adapters/output/github/annotations-reporter.test.ts`、`pr-review-reporter.test.ts`；覆盖 error/warning、中文消息、路径空格、diff 外 finding、删除行、多个 finding 和无 token 场景。
- [x] **验证：** `pnpm exec vitest run tests/adapters/output/github && pnpm run typecheck`。

> 5.2 验收记录（2026-09-26）：实现 GitHubAnnotationsReporter、GitHubPRReviewReporter、可注入 REST 客户端与 workflow-command-escaper。对 %/CR/LF/冒号/逗号统一单次转义；仅 target 单个 hunk 内全部属于 addition 的行区间生成 inline，base 删除、文件级、diff 外位置保留到 summary 与 properties。回填采用 COMMENT 并绑定 commit_id，执行 1 MiB 制品上限、严格 Schema、可信 SHA-256 摘要、仓库/PR/run/head 与可信 GateDecision 校验；提交前复核当前事件/工作树及远端 head。无 Token、只读、Fork 零 API 请求，401/403/网络/摘要写出异常降级且不改门禁、不重试；超出本地评论数量或载荷预算保留完整摘要。源码/模型文本统一脱敏，不覆盖已有 JSON/SARIF。专项 2 文件 40/40 测试全部离线 Mock 通过；typecheck、lint、format:check、build 全通过；全量 38 文件 995/995 测试通过。接入与信任边界见 docs/github-feedback.md；可信制品摘要必须通过独立可信渠道传递，远端校验后的竞态由 commit_id 绑定原 SHA 防止错投。工作流接线与真实平台验收仍按 5.3 推进，本任务未调用真实 GitHub 写入 API。

### 5.3 编写 GitHub Actions 工作流模板（[x] 模板与离线验收）

- [x] **实现补充：** 工作流区分可信与 Fork 分支，落实 5.1 的权限/凭据/代码执行隔离，第三方 Action 固定完整 commit SHA；引入 SARIF artifact 和 Code Scanning 上传步骤，上传能力按事件、仓库功能与权限判定，仅在需要且允许的可信 job 赋予 `security-events: write`。缺少上传权限仍保留报告并解释原因；收集 SARIF 与上传不能吞掉原始 aigit 退出码，最终步骤恢复 0/1/2 语义。
- [x] **测试补充（离线）：** YAML 测试断言 Fork 不注入 secret、不运行特权 head、不共享可写缓存、checkout 不持久化凭据、Action SHA 固定、SARIF 路径与条件正确以及门禁失败仍上传允许的 artifact 并保持失败。
- [ ] **平台验证（保留待验收）：** 测试仓库分别执行可信 PR 与 Fork PR dry run，记录 SHA、事件、有效权限、退出码和 SARIF 导入结果；平台不可用时记录未验收原因，不打勾。

- [x] **实现：** 创建 `.github/workflows/ai-gatekeeper.yml`；包含 checkout、Node/pnpm、依赖缓存、secret 注入、`aigit review --base ... --head ...`、SARIF 与 Job Summary 输出（按本次 5.3 指令）、超时、权限最小化和失败退出码处理；补充 `.env.example`、可信 CI JSON 配置及 CLI PR 路由。
- [x] **测试：** 创建 `tests/ci/workflow-template.test.ts`；解析 YAML，断言触发条件、权限、Node/pnpm 版本、命令参数、secret 名称、timeout 和 artifact/SARIF 配置；实际执行 YAML shell 验证退出码保存与恢复。
- [x] **验证（离线）：** `pnpm exec vitest run tests/ci/workflow-template.test.ts && pnpm run lint && pnpm run format:check && pnpm run typecheck`；真实 PR workflow dry run 单独列于平台验证项。

> 5.3 离线验收记录（2026-09-27）：模板包含 review-trusted、review-readonly、publish-sarif、gate 四个 Job，顶层 permissions 为空。两种审查仅 contents: read，Fork/Dependabot 不注入模型密钥、不访问共享缓存；根目录从 base SHA 构建工具，head checkout 只作为 Git 数据读取。checkout 均 fetch-depth: 0 / persist-credentials: false；安装 frozen lockfile / ignore-scripts；所有外部 Action 的完整 commit 从官方仓库 tag 核实，CodeQL 使用 peeled commit。语义调用与 SARIF 上传分别通过显式仓库变量启用，上传写权限限独立可信 Job，always 保留 artifact；最终 gate 等上传完成恢复 0/1/2，缺输出、setup 失败或取消按 2。补齐 CLI --base/--head 到 5.1 输入源，Fork/缺密钥时软跳过语义并写入 Coverage/diagnostics，CI preset fail-open 不影响阻断 findings，原 staged 认证 hard failure 保持。新增 yaml 2.9.1 开发依赖并更新锁文件，.env.example 已解除忽略。YAML 契约含实际 Bash 退出码测试 15/15，PR CLI 临时 Git 集成 7/7；lint、format:check、typecheck、build 全通过，全量 40 文件 / 1017 测试通过。详见 docs/github-actions.md。当前工作区无 .git/remote 或指定 GitHub 测试仓库，未执行真实 Actions dry run / Code Scanning 导入，该平台项保留未勾选；5.4 未启动。

### 5.4 构建基准测试套件

- [x] **实现补充：** 固化指标契约：Precision（查准率）=`TP/(TP+FP)`，Recall（召回率）=`TP/(TP+FN)`；由带版本的人工标注和 rule/category + path/side + 行区间匹配进行一对一匹配，明确容差，重复预测不得重复算 TP。增加无缺陷负样本；零分母输出 null 及原因，不记为 100%。分别报告 micro 总计与类别/分析器分组；误报率若用 `FP/(TP+FP)` 须命名 false discovery rate，只有定义 TN 后才报告 `FP/(FP+TN)`。
- [x] **实现补充：** P95 使用排序后第 `ceil(0.95*N)` 个端到端墙钟样本，计入装箱、排队、重试与报告；单列预热、成功、失败/超时和全部样本，不删除慢失败造成幸存者偏差。固定硬件/OS/Node、模型版本、温度/seed（若支持）、配置、corpus、重复次数及缓存状态；真实模型允许波动，报告样本量，离线 deterministic 验证须可复现。Token 分别统计输入/输出/缓存/重试及总量，区分估算与 provider usage，缺失值不得填 0；按带日期、币种与单位的价格表计算每次/每提交/总体成本，覆盖率和失败率同时呈现。添加 `benchmark` script，离线 smoke 默认禁止真实 API 调用，量化阈值写入版本化 baseline/config 后才能用于回归门禁，不事后调阈值。
- [x] **测试补充：** 原 runner 测试断言 TP=3、FP=1、FN=2 时 Precision=0.75、Recall=0.6；耗时 1..20 的 P95=19；覆盖零分母、重复预测、位置容差边界、缺失标注、超时入统计、缓存/重试费用、usage 缺失与估算标记、baseline 阈值边界。离线 smoke 断言完整结果 schema 和稳定指标，真实运行单独保存配置及原始计量，不把模型输出稳定性当成确定性保证。

- [x] **实现：** 创建 `benchmarks/corpus/`、`benchmarks/fixtures/`、`benchmarks/runner.ts`、`benchmarks/results/`；收集 20～30 个包含已知缺陷的提交/fixture；记录召回率、误报率、平均耗时、P95 耗时、Token、成本、覆盖率和失败原因；固定模型、配置和数据版本。
- [x] **测试：** 创建 `tests/benchmarks/benchmark-runner.test.ts`；使用小型 deterministic corpus 验证结果 schema、指标计算、重复运行稳定性、超时与缺失标注处理；不得把真实 API key 写入 corpus。
- [x] **验证：** `pnpm exec vitest run tests/benchmarks/benchmark-runner.test.ts && pnpm run benchmark -- --fixture tests/benchmarks/fixtures/smoke && pnpm run typecheck`。

> 5.4 验收记录（2026-09-27）：新增 benchmarks/types.ts（Zod）、metrics.ts、matcher.ts、runner.ts 与离线隔离 worker，package.json 接入 benchmark 脚本并将 benchmarks 加入类型检查。版本化 corpus v1 共 30 个合成 fixture（20 正例、10 负例，含 3 个 base 删除样本），smoke 6 个样本（4 正例、2 负例）；标注包含 rule/category/path/side/闭区间，缺标注与重复标注拒绝。确定性最大匹配保证 1-to-1，重复预测计 FP；零分母解释性 null，FDR 不冒充 FPR。P95 为 nearest-rank，失败/超时/截断均入总体样本，预热另列，原始逐样本计量保留；worker 超时可终止，fetch/socket/HTTP 等离线网络入口禁用，不传模型凭据。分列 input/output/cache/retry，provider/estimated/missing/not-applicable 严格区分；缺 usage 不填 0，版本化本地零价表提供逐次、每千行、测量/预热/总体成本，测试用非零合成价格验证收费数学。预先固定 baseline，保存硬件/OS/Node/依赖版本、配置/语料/源码锁文件 hash。专项 22/22、smoke 与 corpus 脚本 exit 0、typecheck/lint/format:check 全通过；全量 41 文件 1039/1039。Corpus TP=20 FP=0 FN=0，Precision=1 Recall=1 FDR=0，Coverage=1，失败率=0，平均 276.93ms、P95=285.02ms（30 个冷进程样本），Token/模型费用=0；smoke TP=4 FP=0 FN=0，P95=287.74ms。结果与原阈值保存在 benchmarks/results/，口径见 benchmarks/README.md。指标仅代表合成规则回归集，不外推生产效果；未调用真实模型，不声称当前托管模型价格或实时模型基准。Windows tsx 沙箱用户信息限制经一次权限验证恢复，未发生配额耗尽/自旋重试。5.5 未启动。

### 5.5 完善项目架构设计文档与 `README.md`

- [x] **实现补充：** 文档同步 Index/OID 流读取上限、POSIX 路径边界、WASM 资源所有权、三维编码映射、Token Bin-Packing、源码注入隔离、Soft/Hard 分类矩阵、规则作用域例外、SARIF 支持/删除行限制、Fork 信任边界与 Benchmark 公式及成本口径；明确每项限制与未覆盖能力。
- [x] **测试补充：** 原文档契约测试核对 SARIF CLI 示例、0/1/2 错误矩阵、Fork 模板默认权限和 Benchmark 字段/公式与实现一致；所有新增测试和对应验收命令必须通过，不能以本文档更新代替功能验收。

- [x] **实现：** 更新 `README.md`、`docs/architecture.md`、`docs/data-model.md`、`docs/ci-integration.md`、`docs/benchmark.md`；说明 Engine/Adapter 边界、Git raw + patch 汇编、Tree-sitter WASM 分发、Token 预算、Policy Engine、退出码、隐私边界和已知限制。
- [x] **测试：** 创建 `tests/docs/readme-contract.test.ts`；断言 README 中的命令、退出码、目录、环境变量和 workflow 文件实际存在且与实现一致；检查不再声称“审查了被跳过的文件”。
- [x] **验证：** `pnpm run test && pnpm run typecheck && pnpm run lint && pnpm run format:check && pnpm run build && pnpm pack --pack-destination .tmp/release`。

> 5.5 本地验收记录（2026-10-02）：新增根 README、MIT LICENSE、第三方许可说明，以及 architecture/data-model/ci-integration/benchmark 专题、三分钟 demo、interview 知识库和 release 记录。文档以实际 CLI/配置为准：OPENAI_API_KEY 为 CLI 凭据，OPENAI_BASE_URL/OPENAI_MODEL 仅独立联调脚本读取；默认 Token 为启发式，Corpus v1 为 30 个合成回归样本，冷进程耗时包含 WASM；跳过文件不称为语义已覆盖。8 个文档契约测试直接核对 Commander options、路径/链接、环境读取者、严格 Schema JSON 示例、0/1/2、Fork YAML 和保存指标。全量 42 文件 1047/1047、typecheck/lint/format:check/build 全通过。初次 tsx 沙箱 uv_os_get_passwd ENOMEM 经一次权限验证恢复，同套全量通过，未删测试或自旋。pnpm pack 成功；scripts/verify-package.mjs 在独立中文/空格临时目录解包，以本地缓存 offline/frozen-lockfile/ignore-scripts 安装生产依赖，未联接源码 node_modules；TS/TSX 无 AST fallback，pass=0，text/json/sarif block=1，hard=2；随后完整依赖安装通过。分发包含 70 JS、70 d.ts、3 WASM、2 上游 license、README/根 LICENSE、配置、专题和归档指标。最终包及其摘要保存在 .tmp/release/，核验结果见 docs/release.md。包保持 private:true，未执行 registry 发布或外部回填。真实 GitHub 平台、macOS/Linux 和缺失 Git 历史的项目继续保留未勾选。

- [x] **M5 研发与本地/离线验收通过：** 5.1～5.5 的实现、专项测试、全量回归、量化评测、文档与打包均完成。
- [ ] **M5 平台总验收：** 承接 5.3 保留项，可信 PR SARIF 实测与 Fork PR 受限运行需测试仓库/运行证据；当前无 `.git`/remote 或指定测试仓库，不以 Mock 替代。

**M5 里程碑验收：** GitHub PR workflow 能将 Finding 定位到修改行并按策略稳定阻断；可信 PR 完成 SARIF 导入实测，Fork PR 完成无特权凭据的受限分析实测；Benchmark 提供带标注、样本量与配置版本的 Precision、Recall、P95、Token/成本及覆盖率/失败率结果；README 能让面试官从架构、代码、测试、CI 和指标完整理解项目。

---

## 最终发布前总验收

- [ ] 五个里程碑全部按顺序完成，所有子任务均为 `[x]`。（研发/离线子项已完成；5.3 真实平台验收保留。）
- [ ] Windows、macOS、Linux 基础命令与测试通过。（Windows 已通过；macOS/Linux 无实机或 runner 证据。）
- [x] `pnpm install --frozen-lockfile` 可从干净目录完成安装。（解包目录 offline/frozen-lockfile/ignore-scripts，生产及完整依赖均验证；须预备锁文件和本机缓存。）
- [x] `npm pack` 产物包含运行所需 JS、声明文件、WASM、license 和 README。（使用 pnpm pack 生成同类 npm tarball 并解包运行。）
- [ ] M1 无 Tree-sitter/LLM 依赖，M2 前无 AST 逻辑，M3 前无模型调用，M5 前无 GitHub 门禁逻辑。（当前 Engine/Domain/Ports 未导入 Adapters；历史阶段需 Git 历史独立核验，当前无 `.git`。）
- [x] 所有核心领域对象均可被 JSON 序列化，schema version 已确定。（领域契约、集成及文档 JSON 测试通过；ReviewResult="1"，Benchmark="1.0.0"。）
- [x] 退出码、coverage、跳过原因和工具错误已写入文档。
- [x] Benchmark 结果、限制和隐私说明已进入 README。
- [x] 至少准备一个 3 分钟演示：staged 修改 → AST context → finding → policy block。（docs/demo.md）
- [x] 至少准备一个面试讲解：为什么 Git raw metadata、parse-diff、Tree-sitter、Token planner 和 Policy Engine 要分层。（docs/interview.md）

## 变更记录

未完成任务的原验证命令与补充验证命令均为必验项；测试补充写入原测试文件时由原命令执行，新测试文件由补充命令执行。含 `&&` 的命令在不支持该语法的 Windows PowerShell 中逐条执行并检查退出码，任一步失败即停止，不得继续打勾。下列参考资料用于后续实现核验，不代表功能已通过验收：

- [Git cat-file 批处理协议](https://git-scm.com/docs/git-cat-file)
- [web-tree-sitter 官方说明](https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md)
- [GitHub SARIF 支持范围](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support)
- [GitHub 特权 PR 工作流安全边界](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)

| 日期 | 变更 | 原因 |
|---|---|---|
| 2026-09-21 | 升级 M1.6 至 M5 的实现、测试与验收约束，状态保持未开始 | 补齐流缓冲保护、WASM 释放、编码映射、装箱/防注入、降级边界、SARIF、Fork 隔离与量化 Benchmark；保留 M1.1 至 M1.5 原文和单线推进规则 |
| 2026-09-21 | 创建全周期研发任务清单 | 固化五个里程碑、依赖边界、测试与验收规则 |
| 2026-09-21 | 完成并验证 1.1 项目基线搭建 | 固定 Node 22+ / pnpm 10.30.3，使用 tsc、Vitest、Biome recommended 与 tsx，生成锁文件；其余任务保持未开始 |
| 2026-09-21 | 完成并验证 1.2 领域类型与 Zod 契约 | 落盘领域 Schema、推导类型与统一导出；89 个领域测试及完整 90 个测试通过，类型/格式/lint/构建通过 |

## 排查报告 P1 修复（2026-10-05）

范围：`docs/project-review-2026-10-03.md` 中 A01、A02；按本次用户指令优先实施，不推进其他平台验收或 P2/P3 能力。

- [x] **A01 实现：** 保留健康作用域规则 AST，不因同文件无关语法错误隐式降级；确定性分析缺失 syntax 时 Coverage 明确记录 parse-fallback，默认 fail-closed 保持有效。
- [x] **A01 测试：** Builder 跨作用域错误回归；Coverage 缺失 syntax 与有效空 syntax 区分；构建 CLI 的 text/json/sarif 危险调用阻断与安全修改通过。
- [x] **A02 实现：** CLI 向 SARIF 传入 FileChange；SARIF 与 GitHub 输出从 base/target 快照、hunks 发现并清洗敏感值，PR 评论和只读 fallback 共用安全呈现。
- [x] **A02 测试：** 普通模型问题引用不透明合成凭据的跨格式、诊断、annotations、summary、mock PR 回归；保持 schema 合法、输入不变和原门禁结果。
- [x] **交付与文档：** 将 `.gitignore` 的 coverage/ 限定为 /coverage/，解除对核心 Coverage 源码和测试的误忽略；同步 Coverage、reporter、GitHub 文档与排查报告状态。
- [x] **验证：** 专项 7 文件 151/151；全量 43 文件 1064/1064；typecheck、lint、format、build、git diff --check 通过。新增 17 项回归，未删除原测试。

实际验证使用现有本地工具，不安装依赖：

```powershell
node node_modules/typescript/bin/tsc --project tsconfig.check.json --noEmit
node node_modules/@biomejs/biome/bin/biome lint .
node node_modules/@biomejs/biome/bin/biome format .
node node_modules/typescript/bin/tsc --project tsconfig.json
node scripts/copy-wasm.mjs
node node_modules/vitest/vitest.mjs run --maxWorkers=2
git diff --check
```

全量测试在正常 Windows 用户环境执行，避免此前已确认的 tsx 沙箱用户信息限制。没有调用真实模型、GitHub API 或其他付费服务，没有新增依赖，也没有 git add/commit。P2/P3 与真实平台验收保持待完成。
