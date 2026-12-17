# 本地输出报告器（4.4）

统一入口：`src/adapters/output/index.ts`。输入为 schema 验证通过的 ReviewResult；终端与 SARIF 可额外传入 FileChange[] 发现源码敏感值，终端也用它展示已采集的 diff，不读取工作区。reporter 不重新计算 Policy、不改变门禁、不调用外部 API。CLI 的 text/json/sarif 接线和退出码属于 4.5。

```ts
const terminal = new TerminalReporter({ stdout, stderr });
terminal.progress("Rendering report..."); // stderr
terminal.write(reviewResult, { format: "text", changes: fileChanges });
terminal.write(reviewResult, { format: "json", changes: fileChanges }); // 仅 JSON 到 stdout
const sarif = new SarifReporter({ version: "0.1.0", knownSecrets: [] });
const json = sarif.render(reviewResult, fileChanges); // 返回完整 JSON；调用方负责写出
```

## 终端

按文件、侧别和行号稳定分组，展示 Gate、文件/修改行覆盖率、跳过原因和 Finding 卡片。critical 使用加粗紫红，error 红色，warning 黄色，info 青色；仅 stdout.isTTY=true 且 NO_COLOR 未设置才产生颜色，NO_COLOR 空字符串也禁色。非 TTY/JSON 不产生 ANSI。默认使用真实进程流/环境，测试通过注入流和 env 控制。

使用 string-width 与 grapheme 分段测量全角中文、组合字符、emoji，英文优先空格换行，长词再按字素折行。宽度取配置或终端 columns，缺省 80、上限 200；1 列终端无法容纳的双列字素显示 `?`。显示宽度按常见 Unicode 终端计算，具体字体和终端的 emoji 宽度仍可能不同。diff 仅取对应侧附近行，最多 8 行并明确提示截断；`>` 标记命中区间，`+/-` 保留修改方向。文件级及全局发现不伪造行号。

render 仅返回卡片文本；write 将文本或 JSON 写 stdout，diagnostics 写 stderr；progress 始终写 stderr。流写入同步异常向上抛出，由后续应用层映射工具错误；本模块不处理进程退出码或异步流生命周期。

## SARIF 映射

依据 [GitHub 官方 SARIF 支持文档](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support) 与完整离线 schema：

| 领域字段 | SARIF |
| --- | --- |
| 工具信息 | `$schema`、version=2.1.0、runs[0].tool.driver.name=aigit/version |
| ruleId | 按规则名排序的 rules 目录，以及结果的 ruleId/ruleIndex |
| critical/error、warning、info | error、warning、note |
| target 路径及行区间 | physicalLocation.artifactLocation 和 1-based region |
| fingerprint | partialFingerprints.primaryLocationLineHash 与 aigitFingerprint/v1 |
| base 删除锚点 | 无 locations；properties.baseAnchor 与 locationOmittedReason |
| 文件级/全局 | 文件级有 artifactLocation、无 region；全局无 locations |
| coverage、降级状态、Gate | run.properties，保留真实 complete 状态 |
| diagnostics | invocations[].toolExecutionNotifications 和 run.properties.diagnostics |

路径按 POSIX 分段 URI 编码，不先 decode：原始 `%20` 输出 `%2520`，中文、空格、井号、问号、引号分别编码。使用抽象 `%SRCROOT%`；实际仓库根由后续上传环境提供，不写入本机绝对路径。敏感或包含控制字符的路径不产生物理定位，避免脱敏后锚定错误文件。

规则目录只包含稳定规则 ID 和通用说明，不从某次 Finding 标题推导规则定义。原始标题/消息经脱敏后用于结果说明；不导出源码证据、修复代码或私钥正文。凭据规则统一固定脱敏描述。Fingerprint 使用 4.2 的 64 位十六进制值；旧格式指纹以 SHA-256 转换，不直接回显任意字符串。

GitHub 当前仅使用 `primaryLocationLineHash`；这里承接 4.2 身份哈希，保证相同输入的重复扫描稳定，因 4.2 含行号，不承诺移动代码后的告警身份不变。GitHub 需要位置才能显示告警，base/global 无位置结果保留为标准报告记录，不承诺生成 Code Scanning 行注释。[Actions 运行](https://github.com/huzhouquan/CLI_git_ai/actions/runs/50006469895)已验证小型 SARIF 导入，未测试平台容量上限。

## 输出脱敏

在所有文本字段上预扫描并全局替换识别出的 AWS、OpenAI/通用 sk、GitHub、Slack、JWT、Bearer、凭据赋值与私钥头部/正文，替换为 `[REDACTED]`；合并文本扫描支持跨 evidence/diff 行的 PEM。调用方可通过 knownSecrets 提供任意供应商或不透明密钥，已知密钥也会在路径、tags、诊断中遮蔽。删除 ANSI/OSC、C0/C1 与 bidi 控制字符，再由 reporter 添加可信颜色。

CLI 的所有正常输出格式均纳入 FileChange 的 base/target 快照和 hunk 发现敏感值；模型在普通问题描述中引用其裸值时也会脱敏。直接使用终端/SARIF Reporter 的调用方应传入已有的 fileChanges，或通过 knownSecrets 提供已识别值。SARIF 的第二个参数可省略以兼容已有调用，但未提供源码或已知值时无法识别仅出现在普通消息中的不透明凭据。

报告器无法仅凭任意自然语言判断每段短字符串是否为秘密：未识别的私有凭据格式应作为 knownSecrets 显式传入；这层防护不替代输入采集时的密钥管理。测试使用不可用合成样本，检查整个输出不含命中密钥明文。

依赖新增 string-width 7.2.0（运行时）、Ajv 8.17.1/ajv-formats 3.0.1（仅测试），固定在 package.json 与 lockfile。schema 来源、摘要及最小 fixture 见 `tests/adapters/output/sarif/fixtures/README.md`；验收命令与数量见 TASKS.md 4.4。
