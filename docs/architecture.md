# 架构：不可变源码输入与本地决策

项目采用 App / Domain / Engine / Ports / Adapters 分层。
Domain 定义 Zod 数据契约；Engine 消费纯数据及端口；App 装配能力和执行顺序；
Adapters 负责 Git、Tree-sitter、HTTP、终端和 GitHub 协议。

| 层 | 核心入口 | 职责 |
| --- | --- | --- |
| App | src/app/cli/review-pipeline.ts | context → rules → optional semantic → normalization → policy |
| Domain | src/domain/index.ts | FileChange / ReviewUnit / Finding / GateDecision / ReviewResult |
| Ports | src/ports/index.ts | AnalyzerPort / SemanticReviewerPort / TokenCounterPort |
| Input | src/adapters/input/git/file-change-assembler.ts | raw/patch 与 OID blob 汇编 |
| Syntax | src/adapters/syntax/tree-sitter/tree-sitter-manager.ts | Parser/Tree/Cursor 所有权与离线 WASM |
| Engine | src/engine/budget/token-budget-planner.ts | 纯本地预算与确定性 BFD |
| Output | src/adapters/output/index.ts | 已脱敏 text/json/SARIF 与 GitHub 适配器 |

Engine 不导入 GitHub、GitExecutor、Tree-sitter 原生节点或模型 HTTP 客户端。
AST Adapter 将节点投射为 SyntaxTreeView 纯数据，Engine 可以在原生树释放后继续使用。
依赖原则约束的是生产模块，历史里程碑中的“未引入某能力”不是当前整个仓库不存在该能力。

## Git raw + patch + blob stream

raw `-z --no-abbrev` 保存路径、状态、mode 与完整 OID，避免靠 patch 文本猜重命名、
二进制、删除或 mode-only 变化。patch 提供 hunk/context/addition/deletion 的两侧行号。
Blob 通过 `git cat-file --batch` 按 OID 读取；工作区 readFile 无法代表 Index 的 staged 内容，
尤其在 git add 后再次编辑/删除文件时。Index 的 write-tree 指纹前后复核防止快照中途改变。
PR 输入按事件校验 base/head SHA，再取 merge-base，比较 base...head；不执行 head 源码。

批处理协议是状态机：有限 header → 按声明长度读取 payload → 校验换行分隔符 → 下一帧。
先限制长度再分配/累积 payload；正确跨 chunk 和背压处理，stderr 也有独立上限。
默认 blob 20 MiB、总 blob 100 MiB、header 4 KiB、stderr 64 KiB、batch timeout 30 秒。
它是有界读取，不是零拷贝或 O(1) 内存：保留的文本快照和 AST 仍占用内存。
staged 预检可将 submodule/超大 blob 记录为跳过；PR/batch 超限可能直接成为硬故障。
路径通过领域 Schema 要求仓库相对 POSIX；拒绝绝对路径、反斜杠、NUL 和 . / .. 段。
所有 Git 参数以 argv 数组传递；diff 禁用外部 diff/textconv，不拼 shell 字符串。

## AST 作用域与资源所有权

Tree-sitter 原生 C 数据结构位于 WASM 线性内存中；JS GC 不替代显式释放。
`withTree` 在 finally 恰好执行 `tree.delete()`；游标 guard 执行 `cursor.delete()`；
Parser 池 lease 结束 reset，manager.close 后释放 Parser。回调只借用句柄，禁止返回原生对象。
初始化/解析/投射异常、取消和双侧部分失败均进入释放路径。WASM 内存可能保留高水位，
验证活动句柄归零比“RSS 必须下降”更准确。同步 WASM 解析期间取消仍受主线程调度限制。

SourceIndex 保存原始 BOM、CRLF 和 Unicode 内容，以行首表和非 ASCII 检查点执行
行列 ↔ UTF-16 offset ↔ UTF-8 byte 映射。领域行列 1-based；字符/字节范围半开区间。
锁定的 web-tree-sitter 0.27.0 `parse(string)` 节点 index 实测为 UTF-16，不能直接当原生 byte。
emoji 代理对内部和 UTF-8 多字节内部位置会拒绝；CRLF 不改写后再计算行号。
TS/TSX grammar 只从 dist/wasm 读取，没有 CDN 回退。

ScopeLocator 从实际修改行选择 callable/class/module 等语义范围，合并同闭包重叠上下文；
ReviewUnitBuilder 附加两侧 patch、imports、声明和邻近上下文。
错误节点、不可用 AST 或范围上限触发 fallback-window；规则做保守词法扫描，confidence=0.6。
作用域是语法闭包，不是完整调用图或跨文件数据流分析。

## 预算、BFD 与弹性

TokenBudgetPlanner 先按风险 priority，再按重新估计的大小降序与稳定身份排序，尝试已有箱。
每次候选合箱重新序列化并去重 contexts，然后调用 TokenCounterPort 重新计费，选剩余容量
最小的可用箱；无可用箱才开新箱。上下文共享必须同文件、同侧、同位置、同来源与同文本。
文件额度按单文件投影保守收费，仓库额度按实际批次收费；输出、system、安全余量与重试预留均计入。
超大单元按层裁剪上下文，但不能移除 patch 或所有修改锚点；仍装不下则 over-budget。
这是确定性 Best-Fit Decreasing (BFD) 启发式，不能承诺全局最优。

默认 CharacterTokenCounter = ceil(UTF-16 code units / 4)，包括空白；不是 tokenizer 或可靠上界。
精确计数需注入对应提供商的 tokenizer；预算计数与 provider 实际 usage 分开。
HTTP Adapter 使用 p-limit 控制并发，p-retry 对网络/429/可重试服务故障进行指数退避，
尊重 Retry-After，取消与端到端 timeout 覆盖排队和读取。认证/协议错误快速失败。
CLI 当前串行处理 semantic batches，客户端 concurrency=1；端口客户端独立使用时可配置并发。
CLI maxRetries 默认 0，规划器预留与客户端配置必须一致。

## 不可信输出与本地门禁

固定 system 指令与源码 JSON 数据封装分离；源码控制片段可逆转义，模型回复在 Schema、
FileChange/ReviewUnit 归属及 actual changed lines 三重校验后才成为 Finding。
这降低 Prompt 注入影响；不把模型遵循提示词当作安全保证。
Finding 不含 shouldBlock；本地 PolicyEngine 根据规则、severity、confidence 和 Coverage 裁决。
归一化 fingerprint 用规则/路径/侧别/区间/规范标题/证据生成 SHA-256；去重后稳定排序。
本地规则与 LLM 合并优先保留确定性证据/置信度、提升最高 severity、保留来源 tags。

| 状态 | 例子 | 处理 |
| --- | --- | --- |
| Soft Degradation | unsupported language、over-budget、部分批次耗尽、PR 语义跳过 | Coverage 不完整；fail-open/closed 由本地配置决定 |
| Hard Failure | Git 损坏、非法配置、认证、内部协议、必须分析层完全失败、报告写出/取消 | ExitCodeMapper 返回 2，优先于策略阻断 |
| Policy Block | 严重性/置信度阈值或强制规则、覆盖率策略 | 返回 1 |
| Pass | 无阻断项且覆盖率策略允许 | 返回 0 |

Reporters 不计算门禁；GitHub 回填失败也不会重算为 pass。详细数据见 [data-model.md](data-model.md)，
CI 发布边界见 [ci-integration.md](ci-integration.md)。
