# AST 作用域定位契约（M2.3）

## 数据与所有权边界

`SyntaxNodeView` 是扁平节点表中的纯数据记录：`id`、归一化 `kind`、`named`、1-based 闭区间 `range`、
半开 UTF-16 `utf16Range`、复制出的 `name`、`children` ID 数组、`parent` ID/null、`hasError`、`missing`、
`preferEnclosingCallable`。父子关系没有对象循环，可直接 JSON 序列化。
原文单独传递，不给每层嵌套节点复制完整 text，避免嵌套源码重复占用空间。名称最多复制 256 UTF-16 单位。

`projectSyntaxTree(manager, source, options)` 在 `withTree` 内以单个 cursor 迭代遍历，不使用递归。
Cursor 由投射器 finally delete，Tree 由 withTree finally delete；Promise 兑现时原生 Tree 已释放。
Engine 只接收 `SyntaxTreeView`，不导入 Tree-sitter，不保存 native Node、Cursor、Tree 或延迟回调。
调用方负责最终 `manager.close()`。源码必须与投射时一致。

Adapter 将语法节点转换为 function/method/class/interface/module/file/other/error；具体 grammar 节点名称仅在 Adapter。
本任务只提供基础归一化映射，不提前实现 2.4 的文件扩展名选择和语言 profile 文件。
为准确表达接口作用域，`ReviewScopeKindSchema` 向后兼容地增加 `interface`；未实现 2.5 的 ReviewUnit 组装器。

## 定位与合并

1. 验证并排序变更行，合并重叠/相邻范围；不修改调用方输入。
2. 从根向下求交。当恰好一个子节点命中并包含整个变更范围时继续下探；多个同级节点命中时停在共同容器。
3. 从命中节点提升到最近的具名语义边界。嵌套箭头函数优先所属外层函数/方法；无所属 callable 的独立箭头函数保留自身。
4. 同一闭包的多个不连续 hunk 合并，changedRanges 保留不连续区间。祖先/后代闭包或同一行的歧义范围按共同祖先合并。
   排序后使用栈处理重叠范围，提升后的范围还能吸收之前的组。
5. 一个变更范围跨两个方法时提升到类，跨两个顶层函数时提升到文件。不同 hunk 分别命中独立兄弟函数时保留两个闭包。

结果为 `LocatedScope[]`，带 side、kind、name、range、utf16Range、changedRanges、content、fallbackReason。
输出内容按整行截取，保留缩进、export 前缀与原始换行；同一行无法由 Git 行号区分的多个节点保守提升到共同作用域。
根覆盖整个文件（包括空文件/EOF 虚拟行），因此顶层、空白和导入修改可以落到 file。

## 双侧与删除

- `locate`：单侧树与变更行范围。
- `locateSides`：分别定位 base/target，结果固定 base 在前，不把两侧行号混用。
- `locateHunks`：只从 `DiffHunk.lines` 的 deletion/addition 提取 base/target 实际变更行；忽略 context。
  纯删除只输出 base scope，即使该 hunk 的 targetRange 因上下文不为 null，也不创建 target 删除锚点。
  整文件删除可仅提供 base；新增可仅提供 target。含实际变更的一侧缺失 snapshot 属于输入错误，明确抛错。

## 降级与限制

默认参数：fallbackContextLines=5、maxScopeLines=300、maxScopeBytes=65536、投射 maxNodes=100000。
选中闭包包含 ERROR/MISSING 或 hasError 时降级；无关兄弟节点的错误不会污染健康函数。
超出语义闭包行数/UTF-8 byte 限制、没有可用语义节点、没有树、数据链接无效或投射达到节点上限也降级。
原因分别为 syntax-error、scope-too-large、no-scope、no-tree、invalid-tree、projection-limit。

fallback 围绕每个实际变更区间前后扩展固定行数，裁到文件边界；重叠窗口合并，保留全部变更区间。
多个原因相交时取固定字典序首项，保证与输入顺序无关。fallback 不丢弃变更行，因此特别大的 hunk 或单行生成代码
仍可能超过语义闭包大小限制；后续预算/截断属于 2.5 及后续任务。本任务不声称 fallback 是字节硬上限。

取消通过 AbortSignal 协作检查并原样传播；无效 changed range、非法配置、运行时初始化失败或投射基础设施异常
不伪装为成功的语法分析。语法 ERROR/MISSING 和投射资源上限会正常返回 fallback；其他异常由上层处理。
同步 WASM/Engine 工作不能让主线程计时器抢占。树投射期间中断仍经过 finally；进入 Engine 前原生树已释放。

Fake Tree 测试不创建 WASM 或进程；未把环境相关的“纳秒级”时间设为验收阈值。
