# GitHub Actions 集成与信任边界

模板是 [ai-gatekeeper.yml](../.github/workflows/ai-gatekeeper.yml)，可信配置是
[ci-review.json](../config/ci-review.json)。它监听 `pull_request`，不使用
`pull_request_target` 或 `workflow_run` 执行来自 PR 的代码。

## 模板运行方式

1. base SHA 的 checkout 提供可信工具、依赖锁文件、配置和构建脚本。
2. head SHA 检出到 `pr-data`，仅作为 Git 对象输入；不在这个目录安装依赖、
   构建、运行测试或执行 PR 自定义脚本。
3. 两次 checkout 都使用 `fetch-depth: 0`、`persist-credentials: false`。
4. CLI 校验 runner 提供的 `GITHUB_EVENT_NAME`、`GITHUB_EVENT_PATH` 和
   `GITHUB_REPOSITORY`，对齐仓库身份和不可变 base/head SHA；以独立 argv
   执行 `merge-base`、`base...head` diff，不使用分支名拼接 shell。
5. 如果浅克隆缺少 commit/公共祖先，返回结构化工具错误并提示完整 fetch，
   不把空 diff 当成成功。

审查步骤把 GitHub 表达式传入环境变量，然后在 shell 中引用参数：

```sh
node dist/app/cli/main.js review --base "$BASE_SHA" --head "$HEAD_SHA" \
  --cwd pr-data --config config/ci-review.json --format sarif > aigit-report.sarif
```

这不是可直接在任意本地目录执行的 PR 命令：PR 模式需要可信 Actions 事件。
本地使用 `review --staged`；排查作用域使用 `--debug-context --format json`。

## 权限矩阵

| Job | 条件 | 权限 | 模型凭据 | 依赖缓存 |
| --- | --- | --- | --- | --- |
| `review-trusted` | 同仓且非 Dependabot | `contents: read` | 显式启用时注入审查步骤 | 可信 base 锁文件键 |
| `review-readonly` | Fork 或 Dependabot | `contents: read` | 不注入 Secret | 不读写共享缓存 |
| `post-review` | 同仓非草稿、非 Dependabot、显式启用 | `contents: read`、`pull-requests: write` | 无 | 无 |
| `publish-sarif` | 同仓非草稿、非 Dependabot、显式启用且有报告 | `contents: read`、`security-events: write` | 无模型凭据 | 无 |
| `gate` | `always()`，等待审查与 SARIF 作业 | `{}` | 无 | 无 |

顶层 `permissions: {}`。第三方 Actions 均固定 40 位 commit SHA 并保留版本注释。
审查 Job 限时 15 分钟。发布 Job 只消费同一次运行、同一 attempt 的具名报告
artifact，不 checkout 源码或执行报告内容。把 `aigit gate` 设置为仓库必需检查
需要管理员在 GitHub 设置中完成；模板本身不会修改分支保护。

## 可选语义分析与覆盖

在仓库设置中配置 Secret `OPENAI_API_KEY`，并将变量
`AIGIT_ENABLE_SEMANTIC` 设置为字符串 `true` 才会注入模型凭据。
模型地址与名称来自可信 JSON 的 `semantic.baseURL`/`semantic.model`。
CLI 不读取 `OPENAI_BASE_URL`/`OPENAI_MODEL`；独立 GLM 联调脚本才读取它们。

`config/ci-review.json` 启用语义层并选择 `fail-open`。Fork 或没有凭据的
PR 不发模型请求，写入语义跳过诊断和未完成的层覆盖。本地规则仍然运行，
blocking finding 仍返回 1。此配置允许软降级，不免除 Git/配置/认证/协议等
硬故障；硬故障返回 2。CLI 的 staged 语义模式缺密钥属于硬故障，不采用 PR
模式的缺凭据软跳过。未传配置的 CLI 默认仅执行确定性分析。

仅在认可数据出境范围后启用模型：选中的 diff 和上下文会发送给配置的
提供商。CI 安全不能依靠模型服从提示词；模型只输出 Finding，本地 Policy
负责裁决。注入凭据前应审核可信 base 上的工具与配置。

## SARIF 与退出码

报告是本地生成的 SARIF 2.1.0 子集。target 物理行使用仓库相对、URI 编码
路径；base 删除行省略物理位置，在 `properties.baseAnchor` 与
`locationOmittedReason` 保留原因，不能映射到 target 同号行。
稳定 `partialFingerprints` 来源于归一化 Finding。输出层对敏感文本再次脱敏。

两个审查 Job 用 `set +e` 捕获 CLI 原始退出码，写入 `$GITHUB_OUTPUT`，
并在 `always()` 下保留 SARIF artifact。设置变量 `AIGIT_UPLOAD_SARIF=true`
才允许可信独立 Job 上传 Code Scanning；仓库还必须具备该功能和有效权限。
上传失败有说明并保留 artifact，不能把 blocking decision 改成 pass。

最终 `gate` Job 在上传之后恢复原码：0 通过、1 策略阻断、2 工具错误。
缺失输出、审查 Job 失败/取消或非法退出码按 2 处理。上传步骤的
`continue-on-error` 仅针对可选报告回填，不针对审查判定。
GitHub 界面把 1 和 2 都呈现为失败，具体分类保存在日志与 Job Summary。

设置 `AIGIT_POST_REVIEW=true` 后，独立 Job 用可信 base 重新执行确定性检查并复核 head。仅为非草稿同仓 PR 开放写权限。详见[回填适配器](github-feedback.md)。

## 验收范围

[测试 PR #2](https://github.com/huzhouquan/CLI_git_ai/pull/2) 的[Actions 运行](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50006469895)使用 pull_request 事件，base 为 db42c30，head 为 e74721d。仅该测试分支临时放行草稿的两项写入，模型始终禁用。PR Review 以 COMMENTED 发表在 integration/review-demo.ts 第 2 行，SARIF 处理状态为 complete。PR 已关闭，临时变更未合入。默认模板中草稿不注入密钥、不评论、不上传 Code Scanning。

尚未完成真实 GitHub Actions Fork PR dry run。离线测试覆盖 YAML 权限、Secret 隔离和 Bash 恢复 0/1/2。外部 Fork 可用后仍需核对实际权限、无 Secret 证据、禁用写入及门禁结果。详见 [github-actions.md](github-actions.md)。
