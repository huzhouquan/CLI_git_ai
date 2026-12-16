# 新手教程：第一次使用 aigit

跟着本页操作，可以先完成一次无需 API Key 的本地审查，再按需要启用 AI。
默认模式不会发送网络请求，也不会消耗模型 Token。

aigit 审查 Git 中**已暂存的修改**，目前支持 TypeScript/TSX（`.ts`、`.tsx`、
`.mts`、`.cts`）。它会报告调试调用、注释待办标记、危险动态执行 API 和
疑似凭据，并按本地策略给出 pass/block。它不会运行被审查的代码。

## 1. 准备与构建

以下示例使用 **Windows + PowerShell 7**，命令逐条执行。进入本项目目录；
如果项目放在其他位置，将第一条命令的路径换成自己的路径。

```powershell
Set-Location "D:\PoseProject\CLI_git_ai"
node --version
git --version
pnpm --version
```

需要 Node.js **22 或更高**、Git，以及项目固定的 pnpm **10.30.3**。
如果已经安装 Node/Git，但没有对应版本的 pnpm，可执行：

```powershell
npm install --global pnpm@10.30.3
```

随后安装依赖并构建：

```powershell
pnpm install --frozen-lockfile
pnpm run build
```

首次安装依赖需要访问包仓库；安装完成后的默认本地审查可以离线运行。
构建成功后，`dist/app/cli/main.js` 是 CLI 入口，`dist/wasm/` 中包含解析资源。
当前项目以仓库构建方式使用，包标记为 `private: true`；本教程直接通过
`node` 调用入口，不要求安装全局 `aigit` 命令。

**当前目录约定：** 下文所有命令都在本项目根目录执行，直到明确说切换目录。
`--cwd` 用来指定被审查的 Git 仓库，不会改变你的 PowerShell 当前目录。

## 2. 创建独立的练习仓库

这一步把练习放在本项目已忽略的 `.tmp/` 内，不会混进项目提交。
新仓库不需要配置提交身份，也不需要先提交；aigit 支持尚无提交的暂存区。

```powershell
$Project = (Get-Location).Path
$Demo = Join-Path $Project ".tmp/tutorial-demo"
if (Test-Path $Demo) { throw "练习目录已存在，请将 tutorial-demo 改成新名称" }
New-Item -ItemType Directory -Path $Demo -Force | Out-Null
git -C $Demo init
```

创建一段用于审查的示例代码：

```powershell
@'
export function render(value: string) {
  console.log(value);
  return eval(value);
}
'@ | Set-Content -Encoding utf8 (Join-Path $Demo "demo.ts")
git -C $Demo add -- demo.ts
git -C $Demo status --short
```

`git status` 应显示 `A  demo.ts`，即新文件已经进入暂存区。
这里只是写入待分析的文本；不要执行 `demo.ts`。

## 3. 运行第一次审查

```powershell
node dist/app/cli/main.js review --staged --cwd $Demo --format text
$LASTEXITCODE
```

你应看到两类 Finding：

- `debug-rule`：`console.log`，严重性 warning。
- `dangerous-api-rule`：`eval`，严重性 error。

默认策略在 error 及以上、confidence >=0.8 时阻断，所以此次结果为
**BLOCK，退出码 1**。warning 会显示，但默认不单独阻断。
退出码 1 表示审查成功发现了阻断项，按报告修复即可。

| 退出码 | 你应该怎么理解 |
| --- | --- |
| 0 | 当前暂存修改通过本地策略 |
| 1 | 发现阻断项，或覆盖率策略要求阻断 |
| 2 | 工具/配置/认证/Git/报告等执行错误，需要先排查运行环境 |

PowerShell 用 `$LASTEXITCODE` 查看刚刚执行的 CLI 退出码，务必紧接在 CLI
后读取。Bash 中对应 `echo $?`。硬故障 2 优先于策略阻断 1。

## 4. 修复，并重新暂存

把示例改成只返回输入：

```powershell
@'
export function render(value: string) {
  return value;
}
'@ | Set-Content -Encoding utf8 (Join-Path $Demo "demo.ts")
git -C $Demo add -- demo.ts
node dist/app/cli/main.js review --staged --cwd $Demo --format text
$LASTEXITCODE
```

现在应显示 **PASS，退出码 0**。

**为什么必须再次 git add？** 审查读取的是 Git Index 的快照。仅修改编辑器
里的文件，暂存区仍可能保留旧版 `eval`，审查就仍会阻断。同样，没有暂存
任何修改时，没有待审查内容；空结果不代表检查了整个仓库。

## 5. 导出 JSON / SARIF 报告

```powershell
node dist/app/cli/main.js review --staged --cwd $Demo --format json > .tmp/tutorial-review.json
$LASTEXITCODE
node dist/app/cli/main.js review --staged --cwd $Demo --format sarif > .tmp/tutorial-review.sarif
$LASTEXITCODE
```

两份文件都可以用编辑器打开。JSON 有 `findings`、`decision`、`coverage` 和
`diagnostics`；SARIF 是面向 Code Scanning 的 2.1.0 本地报告。
更换输出格式不会改变裁决或退出码。生成 SARIF 文件不会自动上传到 GitHub。
报告放在 `.tmp/` 中，已被本项目 `.gitignore` 排除。

本节重定向示例使用 PowerShell 7；旧版 Windows PowerShell 5.1 的文本
编码不同，建议使用与本教程一致的终端再导出机器可读文件。

## 6. 用在你自己的项目中

首先在**被审查项目**中编辑 `.ts` / `.tsx` 文件，并暂存需要检查的修改：

```powershell
# 将路径和文件名换成自己的项目。
git -C "D:\YourProject" add -- src/example.ts
git -C "D:\YourProject" status --short
```

然后在 **aigit 项目根目录**运行：

```powershell
node dist/app/cli/main.js review --staged --cwd "D:\YourProject" --format text
$LASTEXITCODE
```

上面的 src/example.ts 是示例路径，必须替换为实际修改过的文件。
使用 `.tmp/tutorial-demo` 练习时无需这些替换步骤。

也可以从任何目录调用 CLI 的绝对路径：

```powershell
node "D:\PoseProject\CLI_git_ai\dist\app\cli\main.js" review --staged --cwd "D:\YourProject" --format text
```

## 7. 可选：启用 AI 语义审查

先完成以上本地练习。AI 模式会将选中的 diff/源码上下文发送到配置的
模型提供商，需要可用的凭据和网络；费用取决于提供商，默认离线结果的
零 Token/零模型费用不适用于此模式。

本项目已有 [config/ci-review.json](../config/ci-review.json)，其中启用语义层，
预设 `glm-4-flash` 和智谱兼容端点。应使用与该端点匹配的凭据；更换模型
时在可信 JSON 中修改 `semantic.model`、`semantic.baseURL`。

在 aigit 根目录准备 `.env`，已有文件就保留：

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

用本地编辑器打开 `.env`，填入自己的值：

```dotenv
OPENAI_API_KEY=你的提供商密钥
NO_COLOR=1
```

然后显式加载它：

```powershell
node --env-file=.env dist/app/cli/main.js review --staged --cwd $Demo --config config/ci-review.json --format text
$LASTEXITCODE
```

CLI 不自动加载 `.env`，因此需要 `--env-file=.env`。CLI 读取的凭据变量是
`OPENAI_API_KEY`，模型/地址用 JSON 配置；`OPENAI_BASE_URL`、`OPENAI_MODEL`
只供独立联调脚本使用。根 `.gitignore` 排除真实 `.env`，空 `.env.example`
可以入库。不要把真实凭据写进源码、配置 JSON 或练习代码。

这个 CI 配置对软降级采用 fail-open，blocking finding 仍会阻断。本地
staged 模式显式启用 AI，却缺少/无法认证密钥时返回 2。无 AI 需求时直接
省略 `--config` 和 `--env-file`。

## 8. 可选：查看 AST 与修改快照

```powershell
node dist/app/cli/main.js review --staged --cwd $Demo --debug-context --format json
node dist/app/cli/main.js review --staged --cwd $Demo --debug-changes --format json
```

前者展示作用域、主侧、修改范围与 fallback；后者展示 Git 文件变化与
快照。这两种 debug 模式不执行门禁，不能用作 CI 通过依据。输出包含原始
源码，避免上传敏感内容。debug 模式也不要同时传 `--config`。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 找不到 `dist/app/cli/main.js` | 确认在 aigit 根目录，先运行 `pnpm run build` |
| 提示不是 Git 仓库，退出码 2 | `--cwd` 应指向已初始化的被审查仓库；用 `git -C 路径 status` 验证 |
| 修改了文件却没有 Finding | 先 `git add`；确认修改的是支持的语言，且问题落在实际变更行 |
| 修复后仍然 BLOCK | 再次暂存修复；同时查看 Coverage、diagnostics 和策略触发原因 |
| 没有发现项却返回 1 | 覆盖不完整在 fail-closed 等策略下也会阻断；检查跳过/降级原因 |
| AI 模式返回 2 | 检查 `.env` 是否显式加载、凭据是否匹配端点、JSON 是否有效及网络是否可达 |
| unsupported-language / binary / submodule | 这些文件未完成语义分析；当前支持范围与跳过原因见 README |
| 为什么终端没有颜色 | 重定向、非 TTY 或 `NO_COLOR` 会关闭 ANSI 颜色 |

本地审查只报告实际变更行中的问题，不等于全仓扫描，也不是完整数据流/
类型检查。实际源码质量仍需要类型检查、测试和人工审查。

## 下一步

- [README：配置、退出码与真实限制](../README.md)
- [三分钟演示脚本](demo.md)
- [GitHub Actions 集成](ci-integration.md)：本地先用 `--staged`；`--base/--head`
  是需要可信 Actions PR 事件的模式，不能直接替代任意本地 commit 比较。
- [Benchmark 指标与运行方法](benchmark.md)

真实 GitHub trusted/Fork PR 与 Code Scanning 导入仍待平台验收；本页的
入门流程以本地 CLI 为准。
