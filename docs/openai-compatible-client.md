# OpenAI-compatible HTTP 适配器

`OpenAICompatibleReviewer` 实现 `SemanticReviewerPort`。运行时只使用 Node 原生 `fetch`、`p-limit` 与 `p-retry`；不依赖模型 SDK。构造与配置解析不发出网络请求，只有显式调用 `review` 才执行 HTTP。任务 3.3 的验收全部使用 Mock fetch，不使用真实模型账户或密钥。

## 配置与请求

`new OpenAICompatibleReviewer(options)` 优先读取 `options.apiKey`，缺省时读取 `OPENAI_API_KEY`；两者都缺失或显式传入空字符串时抛出 `AuthenticationError`。不自动加载 `.env`，也不生成隐式测试 Key。离线测试显式传入虚拟凭据。

| 配置 | 默认值 |
| --- | --- |
| `baseURL` | `https://api.openai.com/v1` |
| `model` | `gpt-4o-mini` |
| `temperature` | 0 |
| `concurrency` | 4 |
| `timeoutMs` | 60000 |
| `maxRetries` | 2，即最多 3 次尝试 |
| `retryMinTimeoutMs` / `retryMaxTimeoutMs` | 1000 / 30000 |
| `maxCompletionTokens` | 1024 |

`baseURL` 表示 API 根路径；末尾统一添加 `/chat/completions`，只有根域名时补 `/v1`。拒绝带 userinfo、query 或 hash 的地址，关闭 HTTP 重定向，防止凭据随重定向转发。配置错误只使用固定安全消息，不回显任何配置值。

请求设置 `response_format: { type: "json_object" }`、`stream: false`、`n: 1` 和 `max_completion_tokens`。可信 system 指令为导出的固定 `SEMANTIC_REVIEW_SYSTEM_MESSAGE`；路径、源码和元数据全部进入 user 消息的 JSON 数据。`review` 的 model、temperature、timeoutMs 可覆盖构造默认值。3.4 已接入统一安全封装、控制字段拒绝和 `reviewValidated` 验证/有界修复入口，见 `docs/defensive-response-parser.md`。

## 与 3.2 预算的交接

user 消息内容直接复用 `serializeReviewBatch(units)`，所以共享 ContextBlock 引用与规划时的数据字符串一致；一轮 review 内只序列化一次，各次重试复用相同请求体。

调用方必须让规划器与客户端使用一致的模型、计数器和额度：客户端 `maxCompletionTokens` 不得超过 planner 的 `reservedOutputTokens`，客户端 `maxRetries` 不得超过规划时的 `maxRetries`；planner 默认重试预留为 0，而客户端默认重试 2，集成时须显式对齐。`systemInstructionTokens` 应覆盖导出的 system 消息和具体模型的消息包装开销。若修改消息、模型或输出上限，应先重新规划。此适配器不凭空推断调用方尚未传入的仓库预算，也不声称字符估算等于真实 tokenizer 计数。

## 弹性状态机

每个客户端实例共享一个 `p-limit` 队列，每次 HTTP 尝试从发起 fetch 到读完响应体都占用一个名额。退避时释放名额，其他审查可以继续执行。并发上限按实例生效；同一执行队列应复用客户端。

`p-retry` 负责尝试计数、2 倍指数退避与 `[1,2)` 随机乘数；基础退避受 `retryMaxTimeoutMs` 限制。429 支持 Retry-After 秒数（含小数）与 HTTP-date，等待时间取服务端建议与指数退避的较大值，不提前重试。没有有效建议时直接使用指数退避和 jitter。服务端建议可能超过本地退避上限，但整轮超时仍会中止等待。耗尽重试后 RateLimitExceededError 携带最终建议或计算出的退避建议，0 与未知值不混淆。

| 情况 | 端口异常 | 自动重试 |
| --- | --- | --- |
| 401 / 403 | AuthenticationError | 否 |
| 429 | RateLimitExceededError | 在上限内 |
| 500 / 502 / 503 / 504 | NetworkUnavailableError | 在上限内 |
| fetch 网络失败或响应流中断 | NetworkUnavailableError | 在上限内 |
| context_length_exceeded / context_window_exceeded | ContextWindowExceededError | 否 |
| 端到端超时 / HTTP 408 | ModelTimeoutError | 否 |
| 调用方主动取消 | ModelCancelledError | 否 |
| 其他 HTTP 业务错误，包括 400 / 404 | InvalidModelResponseError | 否 |
| 非 JSON、异常响应 envelope、截断或拒绝响应 | InvalidModelResponseError | 否 |

超时从 review 调用开始计算，包含排队、退避、HTTP 请求和响应体读取。主动取消与超时分别使用内部的安全错误作为 AbortSignal 原因；不会透传调用方提供的任意取消原因。排队任务可立即向调用方报告取消，待轮到队列时会检查信号并跳过 fetch，不影响邻近任务。所有退出路径移除调用方监听器、清理截止计时器；重试库和额外等待也响应同一内部信号。

## 响应与脱敏

原始端口 `review` 校验 Chat Completion 的基本 envelope 和 JSON 内容中的 `findings` 数组；3.4 起额外清洗围栏并拒绝控制字段，数组元素仍按原样进入不可信 `rawFindings`。完整 Finding 清洗与本地位置验证由 `reviewValidated` 或 DefensiveResponseParser 执行。缺失的 usage 为 null，不合成伪造的 0 或 total。cached / reasoning Token 是 prompt / completion 的子集，不重复累加。

`latencyMs` 是整轮含排队和重试的单调时钟耗时；`review` 的 usage 是最终成功响应报告的实际统计。`reviewValidated` 发生格式修复时合并首轮和修复响应已报告的用量，缺失保持 null；不能冒充包含所有传输失败尝试的收费总量。重试费用由规划预留控制，修复费用须单独预留；不推算服务端未报告的失败请求费用。

异常消息全部为固定安全文本，不保存响应原文、statusText、底层 cause、请求头或源码 prompt。客户端凭据保存在原生私有字段中；实现没有日志/Diagnostic 输出。测试将虚拟凭据放入服务端错误体、网络异常、取消原因和非法配置值，验证异常的字符串、stack 检视及 JSON 均不包含凭据。

## 离线验收

`tests/adapters/llm/openai-compatible/client.test.ts` 在每项测试前使用 `vi.stubGlobal("fetch", fetchMock)`，从不调用原始 fetch；使用原生 Response 和内存 ReadableStream 构造响应，fake timers 控制退避和截止时间，并重置环境变量。没有本地 HTTP server，也没有外部模型请求。包管理安装访问 npm 镜像属于用户单独授权的构建阶段，不属于模型运行时。
