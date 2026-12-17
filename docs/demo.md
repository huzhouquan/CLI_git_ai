# 三分钟演示脚本

演示前完成依赖安装与构建，在独立临时 Git 仓库准备一个已提交的干净
`demo.ts`；使用构建后的 CLI 绝对路径或安装后的 `aigit`。全程不执行
被审查文件。不要在演示录屏中显示真实凭据或原始 debug 中的敏感源码。

## 0:00–0:40：证明读取的是暂存快照

将以下函数加入 `demo.ts` 并 `git add demo.ts`：

```ts
export function render(value: string) {
  console.log(value);
  return eval(value);
}
```

暂存之后可以在工作区把 `eval` 删掉，但不要再次暂存。
运行 `aigit review --staged --debug-changes --format json`，展示 target
OID、addition 与暂存源码仍包含 `eval`。说明 Git 对象是权威输入，工作区
未暂存编辑不会污染审查。debug 是原始排障信息，不产生门禁判定。

## 0:40–1:15：展示 AST 闭包与坐标

运行 `aigit review --staged --debug-context --format json`。展示函数范围、
`primarySide: target`、changed-line hunk 与 `fallbackReason: null`；解释
WASM 树释放后只留下可序列化的 ReviewUnit。中文、emoji、CRLF 在坐标层
统一处理，实际演示可加入一行中文注释。

## 1:15–2:05：Finding 与本地裁决

运行 `aigit review --staged --format text`，展示 console warning 与 eval
error；默认 error/0.8 策略使 eval 阻断，退出码 1。运行 JSON 版，展示
`findings`、稳定 fingerprint、Coverage 与 `decision.decision: block`。
指出 Finding 没有 `shouldBlock`；模型不能直接决定 pass/block。

AI 演示是可选且需要提前授权网络与提供商费用：显式传入
`--config config/ci-review.json`，由安全环境注入 `OPENAI_API_KEY`。
展示语义结果进入同一归一化/策略链路。没有凭据时只演示本地规则，并
明确“本场未运行 AI”；不能把离线结果冒充真实模型联调。

## 2:05–2:40：SARIF 与 0/1/2

运行 `aigit review --staged --format sarif > aigit-report.sarif`，立即记录
退出码（Bash `$?`、PowerShell `$LASTEXITCODE`），展示它仍是 1。
展示 version=2.1.0、ruleIndex、URI 路径、partialFingerprints。补充删除行
使用 baseAnchor properties，不投射到 target 同号行。

移除危险调用与 console 后重新 `git add`，审查返回 0；演示非法配置或非
Git 目录返回 2，说明工具错误优先于 policy block。勿用管道后的解析器
退出码代替 CLI 原码。

## 2:40–3:00：交付证据与限制

展示 README 的 30 个合成样本指标和全量测试记录；说明 P95 含冷启动/WASM、
默认 Token 仅估算、跳过文件不属于已完成语义分析。
打开 GitHub 模板权限矩阵，说明 Fork 不注入 Secret、head 仅作数据。
同仓 PR 已完成门禁实测。展示 SARIF 时区分工作流产物、Code Scanning 导入和真实 Fork，见[发布核验](release.md)。
