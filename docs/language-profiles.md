# TypeScript / TSX Profile 契约（M2.4）

## 路由与边界

`languages/language-profile.ts` 定义 LanguageProfile 与只读注册中心。
`.ts`、`.mts`、`.cts`（包括 `.d.ts`）映射到 typescript grammar；`.tsx` 映射到 tsx grammar。
大小写扩展名、POSIX/Windows 分隔符、中文及空格路径均只进行字符串处理，不访问文件系统或 cwd。
未知扩展名返回 null；显式选择未知路径或与 language 冲突时抛出 TypeError，避免错误 grammar 静默解析。
不传 path/language 的原有调用仍默认 TypeScript，保持 M2.1–M2.3 兼容。

`projectSyntaxTree(manager, source, { path })` 先路由 grammar，再在树存活期间使用 Profile 投射。
具体 grammar 节点名称已从通用投射器迁入 `typescript-profile.ts` 和 `tsx-profile.ts`。
Engine 只看到 SemanticScopeKind 与语言无关 metadata，不导入具体 grammar 或 native Node。

## Profile 接口

- `project(node, source)` 是 Adapter 内唯一的 native Node 读取阶段；返回纯数据。
- `classifyScope(view)` 输入 SyntaxNodeView，返回 function/method/class/interface/module 或 null。file 根节点单独由已有 Engine 管理。
- `symbol(view)` 返回复制出的 name/signature，不访问已经释放的树。
- `isTopLevelDeclaration(view)` / `declarations(tree)` 区分文件顶层声明和嵌套声明、普通语句。
- `imports(tree)` 返回静态导入及原始行范围，复制结果，不暴露原生句柄或修改源视图的 import 数据。

`SyntaxNodeView.metadata` 是可选字段，保持已有 Fake Tree 与消费者兼容；包含 signature、signatureTruncated、
declaration、import、accessor、decorators、jsx，全部可序列化。

## 语法规则

函数声明、函数表达式、生成器、箭头函数、声明式函数签名、方法/抽象方法、类/抽象类、interface、module 均归一化。
类型别名、变量和 enum 作为声明提取，类型别名不凭空变成函数/类作用域。
顶层判断解开 export/ambient 包装，以及 grammar 对普通 namespace 的 expression_statement 包装；
namespace 内部的 export 声明不伪装成文件顶层声明。

优先使用显式声明名称；匿名赋值函数使用变量、类字段、对象 key 或赋值左值，具名函数表达式保留自己的内部名称。
无名称且无赋值目标的函数使用 `anonymous`。括号包装不会丢失箭头函数的变量名。
签名按 AST body 边界截取，所以参数、泛型、返回对象类型中的大括号不会被误判成函数体。
getter/setter 使用匿名语法 token 判定，不把普通名为 get 的方法误判成 getter。
装饰器从声明自身或 export 包装节点复制，不执行装饰器。

名称/装饰器最多复制 256 UTF-16 单位、签名最多 4096 单位，超长文本追加省略号，避免切断代理对；
签名另有 signatureTruncated 标记。签名用于上下文展示，不是类型检查器或可执行代码。

静态导入支持默认导入、具名/别名、namespace、整句 type-only、单个 type specifier、side-effect 和 import=require。
type 关键字从匿名 token 识别，`import { type as local }` 中的标识符不会被误判。
moduleText 保留引号内部的原始 escape 拼写，不 eval、不做路径解析或网络访问。
动态 import 与 export-from 不计入静态 import_statement 列表；含语法错误的导入不伪装成成功提取。

TSX 扩展 TypeScript 规则，额外标注嵌套元素、自闭合元素、Fragment 和属性的 JSX metadata。
JSX 自身不制造语义闭包，仍由外层函数/方法进行作用域定位。成员标签、连字符属性、布尔属性都保留名称。
泛型/JSX 歧义交给指定 TSX grammar，不使用文本猜测或在失败后换 TS grammar 重试。
实测锁定 grammar 同时接受 `<T,>(...) => ...`、`<T extends object>(...) => ...` 和 `<T>(...) => ...`；
`<T>value</T>` 是 JSX，未闭合 `<T>value` 保留 ERROR 并触发已有 fallback。
grammar 语法接受不代表 TypeScript 编译器类型/语义检查已经通过。

## 资源所有权

所有 metadata 都在 withTree 内生成；原生 cursor/tree 释放后才能对结果调用 symbol/imports/classifyScope。
Profile 不保存 Node/Tree/Cursor、不创建 Query。Profile 投射阶段抛错仍由现有 finally 恰好释放一次。
后续 ReviewUnit 组装留给 2.5，本任务不修改 CLI 或实现上下文预算调度。
