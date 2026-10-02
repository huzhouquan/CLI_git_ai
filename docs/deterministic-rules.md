# 本地确定性规则（4.1）

`DeterministicAnalyzer` 实现 `AnalyzerPort`，仅消费 ReviewUnit，不访问工作区、网络、模型或 Gate。调用方式为 `await analyzer.analyze(units)`。返回严格 FindingSchema；source 和 category 均为 `deterministic`，不包含 shouldBlock。现有 Finding category 枚举增量扩展，保留原有 LLM 分类。

## 语法与变更边界

Tree-sitter Adapter 在树释放前投影调用、构造、debugger、注释和字符串的纯数据事实。Builder 将当前 scope 内的事实写入可选 `ReviewUnit.syntax`，仅携带 1-based 行号、UTF-16 列号和静态 callee 名称，不携带原生节点。旧投影没有规则版本标记、旧 ReviewUnit 没有 syntax、语法错误或 fallback-window 均退化到词法扫描，Finding 标记 `confidence: 0.6`、`lexical-fallback`；有效 AST 为 1、`ast`。

只扫描主侧、同路径的 scope/fallback 源码块。`changedRanges` 是 Builder 从主侧 hunk 修改行派生的依据；候选必须与它相交，最终定位到相交的修改行。附加 imports、adjacent、declaration、patch 和另一侧源码不作为检测输入。base 删除保留 base 锚点。多行调用按整个调用范围检查，注释标记和密钥只按实际命中范围检查。

## 规则与可审计的抑制理由

| ruleId | 检测范围 | 抑制理由 |
| --- | --- | --- |
| secret-rule | AWS access key ID、sk-/GitHub token、私钥头部；凭据赋值中的至少 20 字符、熵至少 3.5 bit/字符的候选 | 占位词、重复字符；普通高熵 ID/散列无凭据赋值上下文时不报 |
| debug-rule | console log/debug/info/warn/error/trace/dir 调用、debugger 语句；注释内 TODO:/FIXME:/HACK: | 普通字符串、模板纯文本、正则字面量不是调用；普通变量和说明字符串不是注释标记 |
| dangerous-api-rule | eval、Function 调用和 new Function；AST 支持 globalThis/window/global 限定 | 普通标识符引用、函数声明、注释和字符串不是执行调用；任意 object.eval 不视为全局 eval |

所有 Finding 只使用固定描述、固定 API 名称或 TODO 标记作为证据，不输出完整源码行。密钥证据统一 `[REDACTED]`，包括私钥头部；同一行多个密钥不会通过其他规则泄露。抑制条件由上述规则和对应回归测试审计，不记录含源码或密钥的抑制日志。

## 限制与验收口径

这是 JS/TS/TSX 语法规则与保守词法兜底，不是跨语言 AST 或数据流分析。AST 支持静态属性、静态字符串下标及可选链；不追踪 API 别名、变量遮蔽、拼接/编码密钥或输入校验流。危险调用表示需要审查，不能证明参数受攻击者控制。词法兜底支持注释、引号、常见正则和模板表达式，但不能在从字符串/注释中段开始的窗口恢复完整语法状态，复杂语法仍可能漏报/误报，因此置信度降为 0.6。

规则无需外部网络或模型 Token；源码扫描及语法事实遍历随输入规模增长，不承诺纳秒级端到端执行。固定合成验收集对 AST/fallback 各执行 12 个正样本和 12 个负样本，共 TP=24、TN=24、FP=0、FN=0；该集合的 Precision/Recall 均为 100%，不代表真实仓库总体效果。密钥样本均为不可用的合成字符串，测试对整个序列化 Finding 断言不存在完整密钥。

本项未接入 CLI 调度、归一化去重或 Policy Engine；这些职责仍由后续任务实现。
