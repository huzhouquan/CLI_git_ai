# 架构答辩知识库

## 讲解主线（约三分钟）

从“输入必须可信、分析可以不可信、裁决必须确定”开始。Git Adapter
读取不可变快照，Syntax Adapter 构建可序列化作用域，Engine 管预算与
Finding，Policy 决定门禁，Output Adapter 只呈现结果。最后用硬故障
退出码 2 和 Fork 无 Secret 两个例子说明层间契约如何保护 CI。

## 常见追问与证据

| 问题 | 关键回答 | 代码/测试入口 |
| --- | --- | --- |
| 为什么不用工作区 readFile？ | staged 与工作区会不同；完整 OID 绑定快照，raw metadata 保留 rename/mode，patch 保留双侧行。cat-file batch 避免逐文件进程，背压与限额避免无界缓冲。 | `src/adapters/input/git/`、`tests/adapters/input/git/` |
| parse-diff 为什么不是唯一事实来源？ | patch 解析只贡献 hunks；binary、mode、submodule、rename 与 OID 仍以 raw Git 元数据为准，再由 assembler 合并。 | `src/adapters/input/git/file-change-assembler.ts` |
| 为什么选 Tree-sitter？ | 离线语法解析与错误容忍，WASM 可跨 Node 环境分发；不是完整类型系统或污点引擎。必须 finally 释放 tree/cursor/parser。 | `src/adapters/syntax/tree-sitter/`、`docs/wasm-lifecycle.md` |
| 中文/emoji/CRLF 为什么需要专门层？ | UTF-16 JS index、UTF-8 byte offset 与 1-based 行列不等价；显式转换比把 byte 当字符可靠。 | `src/engine/context/source-index.ts` |
| BFD 为什么不是简单切数组？ | 不同单元大小不同，重算上下文去重与请求 envelope 才能核对预算；BFD 是启发式、非最优解。 | `src/engine/budget/`、`src/ports/token-counter.ts` |
| 提示词注入能否百分百防住？ | JSON source 隔离和转义减少控制文本混入；不能保证模型行为。严格 Schema、changed-line 归属和本地 Policy 才是最后防线。 | `src/adapters/llm/prompt-safety.ts`、`src/engine/findings/` |
| 为什么不让模型返回 shouldBlock？ | 模型输出不可信且可变，置信度/严重性/规则豁免/覆盖策略在本地确定性计算；Finding 与 GateDecision 是不同契约。 | `src/engine/policy/`、`src/app/exit/` |
| fail-open 是否隐藏工具失败？ | 只适用于允许的软降级，不能覆盖 blocking finding 或认证/Git/协议/输出硬失败；优先级 2 > 1 > 0。 | `tests/app/exit/`、`tests/app/cli/` |
| 为什么删除行不能发 target annotation？ | base 行与 target 同号行可能毫无关联；SARIF properties/summary 保留删除位置，避免错投。 | `src/adapters/output/sarif/`、`src/adapters/output/github/` |
| 如何处理 Fork PR？ | 构建可信 base 工具、head 仅作 Git 数据；只读权限、不注入模型 Secret、不共享缓存、不持久化 checkout 凭据。 | `.github/workflows/ai-gatekeeper.yml`、`tests/ci/` |
| 100% Precision 是否证明生产可用？ | 只说明 30 个合成规则回归样本表现；一对一匹配、失败入 P95、usage 缺失 null 保证口径，尚缺独立生产/真人标注集。 | `benchmarks/`、`tests/benchmarks/` |
| tarball 能否完全脱离 npm？ | 自带 dist/WASM/license，但生产 JS 依赖仍需安装；本地缓存+离线 frozen lock 验证，不宣称零依赖单文件。 | `package.json`、`scripts/verify-package.mjs` |

## 诚实边界

不要声称纳秒级端到端执行、生产精度 100%、精准默认 tokenizer、完整静态
数据流分析或所有平台已验证。当前 CLI 默认串行语义批次；并发能力在适配器
层，不能把它描述为 CLI 已并行。GitHub 模板经过离线契约与 shell 测试，
真实 trusted/Fork 上传测试仍待完成。Windows 发布 smoke 不代表 macOS/Linux。
这些边界和后续验证计划比未经证实的性能口号更能解释工程取舍。
