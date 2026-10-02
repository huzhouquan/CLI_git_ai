# ReviewUnit 组装契约

`ReviewUnitBuilder.build(fileChange, syntax?, signal?)` 是纯数据组装入口，返回深度冻结的 `readonly ImmutableReviewUnit[]`。调用方传入同一 Base/Target 快照对应的 `SyntaxTreeView`，可注入 `AstScopeLocator` 和结构化 `ReviewContextProfile`；Adapter 的 LanguageProfile 满足该接口。Engine 不导入 Adapter、具体 grammar 节点或原生 Tree-sitter 句柄，不执行 IO。

## 变更归属

- 每个 Hunk 按 context 行拆成连续编辑段；含新增行的段以 Target 为主，只有删除行的段以 Base 为主。
- Locator 将同一闭包中的多个编辑段合并；独立函数保留独立单元，顶层和跨作用域修改遵循 Locator 的提升规则。
- 新增文件只有 Target；删除文件只有 Base。重命名的两侧 patch 使用各自路径和行号。
- 原始快照缺失、patch 行内容冲突或变更没有完整分配给作用域时抛出结构化 `ReviewUnitBuildError`，避免静默丢失证据。二进制、无 Hunk 或仅 context 的变更返回空数组。

## ContextBlock

沿用领域枚举：`scope` 表示 primary-scope，`imports` 表示 import，`declaration` 表示 outer-scope，`adjacent` 表示 adjacent-signature，`fallback` 表示 fallback-window。

主作用域按完整行从快照截取。Patch 分 Base/Target 保存，分别保留 `-` / `+` 前缀；连续编辑行合并，不连续片段各有准确范围。它们是审查证据片段，不是包含 `@@` 头的独立可应用 unified diff。每个块记录正确的 side、路径和 1-based 闭区间行号。

导入按主作用域与辅助声明中的标识符引用筛选，副作用导入保留。此处采用保守词法匹配，不做跨文件符号解析；注释、字符串或遮蔽名称可能多保留导入。Unicode 转义名称不能可靠匹配时保守保留。完全包含在主作用域中的导入不重复附加。

同一单元去重重复导入和上下文；不同单元共享相同的冻结块对象，序列化后仍各自具备独立分析所需的导入。不会为了全文件去重而让后续单元缺失依赖。

方法可携带外层类声明头、引用到的相邻方法签名及顶层声明。Profile 额外投射 `signatureRange`，保留源码中真实头部范围；显示签名即使被截短，也不会将省略号写入源码上下文。辅助头部和 import 按精确 UTF-16 边界切片，其 range 标记实际覆盖行。

语法错误、超大作用域及缺少 AST 由 Locator 产生确定性 fallback-window。组装器保留 fallbackReason，不将窗口降级误记成预算截断。

## 不可变输出与初始估算

所有新单元必须携带 budget，并在返回前通过扩展后的 ReviewUnitSchema 校验、递归冻结。领域 Schema 的 budget 保持可选，以兼容已归档的旧数据；新入口的返回类型明确要求 budget。

priority 为作用域权重加主侧变更行数；estimatedTokens 为 `Math.ceil(totalContextChars / 3.5)`；estimatedByteLength 为各块 UTF-8 字节长度之和。Token 数是字符启发式估算，不是 tokenizer 的精确计数或严格上界。truncated 初始为 false，omittedContextKinds 为 []，truncationReason 为 null。此任务不引入 Token 调度器、LLM SDK 或网络依赖。
