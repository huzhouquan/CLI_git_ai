# 发布核验

当前版本见 [CHANGELOG](../CHANGELOG.md)。先构建再运行测试，下面的版本号和统计保留作历史基线。

## 0.1.0 历史记录

状态：任务 5.5 文档与本地发布验收通过（2026-10-02）；外部平台项仍待验收。
版本 `aigit@0.1.0`，包仍为 `private: true`，未执行 npm 发布或 GitHub 写入。

## 可重复检查

```sh
pnpm run test
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run build
pnpm pack --pack-destination .tmp/release
node scripts/verify-package.mjs --archive .tmp/release/aigit-0.1.0.tgz
```

核验器自动查找本机 npm 安装的 pnpm 或项目缓存启动器；使用 Corepack/其他
安装方式时可传 `--pnpm-path /absolute/path/to/pnpm.cjs`。`--store-dir` 可指定
预先准备的缓存根目录；默认从本次安装的 `.modules.yaml` 获取。

离线校验需要本机 pnpm 缓存已具有锁文件中的依赖。校验器检视白名单、
解包到新的临时目录，将可信锁文件复制进去，用 `--offline --frozen-lockfile
--ignore-scripts` 安装依赖，不连接 registry、不执行生命周期脚本。
它在生产依赖安装之后运行 CLI，再验证干净目录的完整依赖安装。
离线安装使用缓存，并非声称 tarball 自带整个 node_modules。

校验用独立 Git 仓库与中文/空格目录，检查 TS/TSX AST、pass=0、三个格式
block=1、hard failure=2、JSON/SARIF 可解析以及 WASM/第三方许可证存在。
运行 CLI 的进程预加载网络禁用入口，源码只用于静态分析。

## 本次本地验收

| 检查 | 结果 |
| --- | --- |
| README / 文档契约 | 8 / 8 通过 |
| 全量 Vitest | 42 个文件、1047 / 1047 通过 |
| typecheck / lint / format:check / build | 全部 exit 0 |
| pnpm pack | 成功生成 `aigit-0.1.0.tgz` |
| 分发内容 | 70 个 JS、70 个 d.ts、3 个 WASM、2 份上游 license、根 LICENSE / README |
| 离线生产依赖安装 | frozen lockfile / ignore-scripts，无源码 node_modules 联接 |
| 独立目录 CLI | TS + TSX 无 AST fallback；pass=0；text/json/sarif block=1；hard=2 |
| 干净解包目录完整依赖安装 | offline / frozen lockfile / ignore-scripts，通过 |

运行环境为 Windows x64、Node 24.18.0、pnpm 10.30.3。初次沙箱运行因 tsx
的 `uv_os_get_passwd ENOMEM` 失败；经一次权限验证后，同一全量套件通过，
没有删除或跳过失败测试。离线安装需要向 pnpm 本机缓存登记临时项目，
该操作经权限验证执行；没有调用模型、GitHub API 或下载依赖。

最终 tarball 的大小、SHA-256 和逐项运行结果保存在仓库
`.tmp/release/verification.json`，不把包自身 hash 写进包内文档形成循环。
校验器失败会保留非零退出码并清理它自己创建的临时目录。

## 未完成的外部验收

- 真实 GitHub Actions trusted PR / Fork PR dry run 与 Code Scanning 导入。
- macOS、Linux 实机 CLI/全量测试；当前只有 Windows 执行证据。
- 仓库历史阶段隔离的独立核验：当前 checkout 没有 `.git` 历史。

以上不以文档或 Mock 测试替代，不自动勾选。平台验证需要指定测试仓库、
相应权限及运行证据；跨平台验证需要对应 runner。演示与答辩脚本见
[demo.md](demo.md)、[路线图](roadmap.md)。
