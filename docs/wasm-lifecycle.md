# Tree-sitter 离线资产与所有权（M2.1）

## 版本与构建

- `web-tree-sitter@0.27.0` 提供 JS runtime 与配套 `web-tree-sitter.wasm`。
- `@vscode/tree-sitter-wasm@0.3.1` 仅提供 TypeScript/TSX grammar；不混用其 runtime。
- `pnpm run build` 将 runtime 重命名为 `dist/wasm/tree-sitter.wasm`，并复制 `tree-sitter-typescript.wasm`、`tree-sitter-tsx.wasm` 和两份上游许可证。
- 发布包的 `files` 白名单包含 `dist` 和本文档。打包前运行 build。

`wasm-assets.ts` 使用 `fileURLToPath(new URL(..., import.meta.url))` 定位资产。
编译模块相对 `dist/wasm/` 定位；源码执行相对同一个构建产物定位，所以开发测试前也须 build。
无 CDN、网络回退、工作目录探测或运行时 grammar 包路径回退。路径支持空格、中文和平台分隔符。

## 缓存与错误

每个模块实例只初始化一次 Emscripten runtime，两个 grammar 的加载 Promise 按语言缓存。
并发首次请求合并；不同 grammar 的动态链接串行执行。成功后重复解析不读 WASM、不重复编译。
一个 runtime 仅接受一个资产根目录；尝试切换返回 `ASSET_ROOT_CONFLICT`。
失败 Promise 保留，不自动重试可能已失效的 Emscripten 状态；修复资产后重启进程。

先离线读取字节并用 `WebAssembly.validate` 拦截损坏文件，再向 runtime/Language 传入字节。
初始化阶段异常统一为 `SyntaxParserInitError`，含 `code`、`asset`、`assetPath`、`cause`。
错误码区分缺失、读失败、损坏、runtime 初始化失败、grammar 加载失败、ABI 不兼容和根目录冲突。
真实 grammar 的 `abiVersion` 必须落在 runtime 导出的兼容区间内，`setLanguage` 还有第二道检查。
仅加载随固定依赖发布的可信资产；这不是执行任意不可信 WASM 的沙箱。

## 原生内存释放

```ts
const manager = new TreeSitterManager(2);
try {
  const result = await manager.withTree(source, async (tree) => {
    return withCursor(tree, (cursor) => ({ type: cursor.nodeType }));
  }, { language: "typescript", signal });
} finally {
  manager.close();
}
```

`withTree` 独占拥有本次创建的树；正常返回、同步抛错、异步拒绝、fallback 和取消最终都经过
`finally`，恰好执行一次 `tree.delete()`。回调只借用 tree/node；禁止手动 delete、copy、保存句柄或返回原生对象。
应返回复制出的纯数据。游标用嵌套且被 await 的 `withCursor`，其 finally 执行 `cursor.delete()`。
禁止脱离 guard 启动未等待的异步任务。此阶段不接受增量 oldTree，也不创建 Query；未来新增资源必须增加对应所有权守卫。
base/target 分别调用 `withTree`，内嵌双侧分析需要至少两个 Parser 容量。

Parser 池默认容量 2，配置范围 1–32；满池立即拒绝，无无界等待队列。
每次 lease 结束 reset 后复用；`close()` 幂等，立即 delete 空闲 Parser，正在使用的 Parser 在 guard 退出时 delete。
初始化期间 close 的请求不会再创建 Parser。取消是协作式：入场前、初始化后、解析后、回调后检查 signal；
解析 progress callback 可观察已经触发的取消，但同步 WASM 解析不会让主线程事件循环调度定时器。
异步回调期间取消/关闭不会提前释放仍被借用的树，必须等待回调结束；回调自身负责响应 signal。

runtime 与两个 grammar 保留至进程结束；本版本 Language 无 delete API。
WASM 线性内存可能保留分配高水位；不把 RSS 是否下降作为释放证据，也不依赖 FinalizationRegistry/GC。

## 验证

```sh
pnpm run build
pnpm pack --pack-destination .tmp/pack
pnpm exec vitest run tests/adapters/syntax/tree-sitter/wasm-loader.test.ts
pnpm exec vitest run tests/adapters/syntax/tree-sitter/resource-lifecycle.test.ts
pnpm run typecheck
pnpm run lint
pnpm run format:check
```

loader 测试实际 npm pack/解包，在系统临时目录内的中文/空格路径运行产物，cwd 位于包外，禁用网络调用。
临时安装仅提供 web-tree-sitter JS 依赖，不提供 grammar 包；包含真实缺失、损坏、初始化/链接失败及模拟 ABI 不兼容。
缓存测试同时统计读文件、初始化、Language.load、WebAssembly.compile/instantiate 次数。
资源测试监视真实 Tree/Parser/Cursor delete，覆盖双侧部分失败、满池、异步取消及关闭。
压力测试预热 200 次后再解析 1500 次，逐树检查无重复释放与活动树归零，记录 4 组 RSS/V8/external/arrayBuffers；
预热后 external/arrayBuffers 增量须低于预先设定的 8 MiB 容差，关闭后全部 Parser/Tree 句柄归零。

上游参考：[web-tree-sitter](https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md)、
[VS Code 预编译资产](https://github.com/microsoft/vscode-tree-sitter-wasm)。
