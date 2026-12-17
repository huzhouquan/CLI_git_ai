# 发布核验

版本 `aigit@1.3.0`。仓库保留 `private: true`，未发布到 npm。各阶段实测与局限见 [CHANGELOG](../CHANGELOG.md)。

## 平台证据

- [同仓草稿 PR #1](https://github.com/huzhouquan/CLI_git_ai/pull/1) 的 [门禁运行](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50000867787) 在提交 `7b83aa5` 上通过，生成 SARIF 产物 `aigit-trusted-50000867787-1`。保留期 7 天。门禁从 base 构建审查工具，独立质量 CI 才构建本次改动。
- [首轮三平台检查](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50000393421) 暴露了 Windows 换行、Unix 路径断言及 macOS 临时目录符号链接问题。[第二轮](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50000867886) 中 Ubuntu 和 macOS 通过，Windows 的 tar 无法识别命令行里的中文临时目录。测试改用相对文件名，安装核验改从标准输入读取包。最终结果见 PR 检查。
- 草稿 PR 不注入模型密钥。Fork 只做了本地模拟，真实 Fork 待验收。[测试 PR #2](https://github.com/huzhouquan/CLI_git_ai/pull/2) 的[Actions 运行](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50006469895)已验证行评论与 Code Scanning 导入，条件见[集成记录](ci-integration.md)。离线上下文对照不代表模型准确率。

## 本地复现

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test --pool=threads --maxWorkers=2 --testTimeout=30000
pnpm run benchmark:context
pnpm run benchmark:semantic
pnpm pack --pack-destination .tmp/release
node scripts/verify-package.mjs --archive .tmp/release/aigit-1.3.0.tgz
```

上下文实验依赖完整 Git 历史。打包核验需要 tar、pnpm 10.30.3 和锁文件所需的本地缓存。可通过 `--pnpm-path` 指定 pnpm.cjs，通过 `--store-dir` 指定缓存根目录。

历史文件回放需要另行下载公开快照，详见[回放报告](history.md)。核验器解包到带中文和空格的临时目录，用冻结的锁文件离线安装生产依赖，验证三份 WASM 和许可证，在新建的 Git 仓库运行 TS 与 TSX。正常提交返回 0，text、json、sarif 阻断均返回 1，非仓库返回 2。最后离线安装完整开发依赖。校验器输出包的 SHA-256 和文件统计。
