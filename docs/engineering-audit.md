# 工程瘦身与冗余清理记录

日期：2026-10-02。范围：源码/测试符号、依赖、临时产物和 Git 忽略规则。
扫描清单先向用户报告，再执行确认后的清理；未修改业务源码或测试用例。
审计开始时已有 README、新手教程与文档契约测试的未提交改动，全部保留。

## 扫描方法与结论

- TypeScript 使用 `tsconfig.check.json` 加上 `--noUnusedLocals
  --noUnusedParameters` 检查，通过，没有未使用 import、局部变量或内部函数诊断。
- 对 TypeScript Program 中 126 个工程 TS 文件收集静态 import/re-export，
  使用 TypeChecker 解析别名和引用；导出函数/类没有零引用候选。
- 对源文本的注释 token 做代码形状扫描，没有发现待清理候选。Biome
  recommended 检查通过；测试字符串中的 console/TODO/eval 是规则测试输入，保留。
- Schema、端口与 barrel 导出属于数据/API 契约，不能仅因没有运行时调用而删除。
  本次扫描没有发现可安全删除的业务 helper，因此没有为减少行数而改动源码。
- package.json 的 11 个生产依赖和 9 个开发依赖逐项核对后，只发现 `ora`
  无任何实际引用。其余依赖有源码、构建、类型或测试工具用途。

无直接 import 不等于无用途：`@vscode/tree-sitter-wasm` 由 copy-wasm 脚本
通过 `import.meta.resolve` 提供 grammar 与许可证；`@types/node`、TypeScript、
Biome、tsx、Vitest coverage provider 分别用于类型检查、脚本或工具配置。

## 依赖与规则变更

移除直接依赖 `ora@8.2.0`，通过 pnpm 10.30.3 的离线模式同步 package.json、
pnpm-lock.yaml 与本地依赖，下载量为 0，没有执行安装脚本。
pnpm 报告移除 11 个包：ora 及下列 10 个不再需要的间接依赖：

`chalk@5.6.2`、`cli-cursor@5.0.0`、`cli-spinners@2.9.2`、
`is-interactive@2.0.0`、`is-unicode-supported@1.3.0`、`log-symbols@6.0.0`、
`mimic-function@5.0.1`、`onetime@7.0.0`、`restore-cursor@5.1.0`、
`stdin-discarder@0.2.2`。

其他仍被使用的共享依赖保留。锁文件仅删除对应依赖与 snapshot 项，未升级其他包。
初次命令发现 pnpm remove 不接受 install 的 `--offline`/`--ignore-scripts`
参数；改用等效的 `--config.offline=true --config.ignore-scripts=true` 后成功。

`.gitignore` 删除末尾重复的 `.env`：已有 `.env*` 继续排除真实配置，
`!.env.example` 保留空模板。`git check-ignore` 实测确认 `.env`、`.env.local`、
`.tmp/`、`coverage/`、`dist/`、`node_modules/` 生效；这些路径没有 Git 跟踪项。

## 删除明细

下表文件数包含临时仓库里的 Git 元数据。删除前对每个绝对路径检查工作区
边界、受保护文件覆盖关系及 reparse point；使用 PowerShell 原生
`Remove-Item -LiteralPath`，未跨 shell 拼接删除命令。

| 删除路径 | 文件数 | 字节数 | 理由 |
| --- | ---: | ---: | --- |
| `.tmp/initial-git-metadata/` | 18 | 26293 | 初始化阶段留下的空 Git 元数据备份，当前根仓库已正常提交 |
| `.tmp/m1-cli-acceptance/` | 22 | 26556 | 早期手工 staged 演练仓库，当前集成测试动态创建独立 fixture |
| `.tmp/m2.6-acceptance/manual.mjs` | 1 | 1192 | 一次性手工验收脚本，无当前执行入口 |
| `.tmp/m2.6-acceptance/staged-bgJAXI/` | 29 | 27372 | 对应手工验收的旧临时仓库；原验收日志保留 |
| `.tmp/tutorial-check-27b1be73cae5417689342f17bbe6c198/` | 24 | 26750 | 新手教程验证结束后的临时仓库 |
| `.tmp/tutorial-check.json` | 1 | 558 | 可重新生成的教程验证输出 |
| `.tmp/tutorial-check.sarif` | 1 | 739 | 可重新生成的教程验证输出，不是 SARIF 离线测试 fixture |
| `.tmp/benchmark-corpus-console.txt` | 1 | 50075 | 控制台重复输出；版本化结果、配置与语料全部保留 |
| `.tmp/benchmark-smoke-console.txt` | 1 | 13982 | 控制台重复输出；版本化结果、配置与语料全部保留 |
| `coverage/` | 28 | 607689 | 旧生成报告，可由 test:coverage 重建 |
| `.tmp/audit-imports.txt` | 1 | 44916 | 本次审计中间文本，结构化扫描结果已保存 |
| `.tmp/audit-scan.mjs` | 1 | 2823 | 本次一次性扫描程序，结论与命令已记录 |

原有冗余共 126 个文件、781206 字节；本次审计产生的 2 个中间文件也已清理。
合计删除 128 个文件、828945 字节，约 809.5 KiB。该数值不包括依赖包移除，
也不把保留在全局缓存中的内容算作释放空间。

## 保留与完整性验证

以下资产保留，并以清理前/后的 SHA-256 验证：

- `dist/wasm/` 的三个 WASM 和上游许可证。
- `tests/adapters/output/sarif/fixtures/` 的离线 Schema 与 fixture。
- `benchmarks/fixtures/`、`benchmarks/corpus/` 的完整数据与标注。
- 审计开始时 `docs/` 下所有 Markdown，以及 README、LICENSE、
  THIRD_PARTY_NOTICES.md、TASKS.md。

受保护清单 48 个文件全部存在且内容一致；全部 56 个测试文件/资产也逐项
哈希一致。没有删除测试、缩减用例或修改断言。

还保留 `.tmp/m2.1-acceptance/` 至 `.tmp/m2.6-acceptance/` 的验收日志、
`.tmp/pack/` 和 `.tmp/release/` 的历史打包证据，以及离线验收仍在使用的
`.tmp/pnpm-bootstrap/`。历史 tarball 是当时的验收产物，不代表本次清理后重新打包。
本次编译仍生成完整 dist，未删除 dist/wasm。

## 清理后严格回归

按用户要求逐一执行，结果均为 exit 0：

```text
pnpm run typecheck       PASS
pnpm run lint            PASS — 148 files, no fixes
pnpm run format:check    PASS — 148 files, no fixes
pnpm run build           PASS
pnpm run test            PASS
  Test Files  42 passed (42)
       Tests  1047 passed (1047)
    Duration  25.27s
```

与清理前记录相比，测试文件数 42、测试数 1047 均未减少。完整测试沿用已验证的
当前用户运行环境，以避开此前确认的 Windows 沙箱 tsx 用户信息访问限制；
没有真实模型或 GitHub API 请求。pnpm 依赖变更使用已有缓存的授权访问。

原始检查日志、保护清单、删除清单及符号扫描结果保存在已忽略的
`.tmp/audit/`。本次未创建 Git 提交。
