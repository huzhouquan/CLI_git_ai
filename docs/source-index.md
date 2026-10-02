# 源码坐标契约（M2.2）

`SourceIndex` 位于 `src/engine/context/source-index.ts`，仅依赖领域 `LineRange` 类型，不依赖 Tree-sitter、Git 或 Node.js API。
原始字符串、BOM、CRLF、组合字符均不做归一化。构造时间 O(N)；行首表与非 ASCII scalar 结束检查点占用
O(行数 + 非 ASCII scalar 数) 空间，ASCII 段无需逐字符记录。所有坐标查询通过二分查找达到 O(log N)，
切片另外需要输出字符串的成本。一次性 `utf8ByteRangeToSlice(source, startByte, endByte)` 会构造索引；批量查询应复用实例。

## API 与单位

| API | 契约 |
|---|---|
| `lineColToUtf16(line, col)` | 行、列都从 1 开始；列按 UTF-16 code unit 计数，不是视觉列、字节列或 Unicode scalar 列 |
| `utf16ToLineCol(offset)` | 返回 `{ line, col }`，合法位置可双向 round-trip |
| `utf16ToUtf8Byte(offset)` | 0-based UTF-16 → 0-based UTF-8 byte |
| `utf8ByteToUtf16(byteOffset)` | 0-based UTF-8 byte → 0-based UTF-16 |
| `lineRangeToUtf16Range({startLine,endLine})` | 1-based 闭区间整行 → `{start,end}` 半开区间，包含原始换行符 |
| `utf16RangeToLineRange({start,end})` | `[start,end)` 实际覆盖的行；非空范围结束在下一行行首时，不包含该下一行 |
| `index.utf8ByteRangeToSlice(startByte,endByte)` | 校验两端后转换，再对索引原文执行 `slice` |
| `utf8ByteRangeToSlice(source,startByte,endByte)` | 同上，一次性便捷函数 |

所有 offset/range 均为 start-inclusive、end-exclusive。EOF 是合法坐标，允许 EOF 处空范围。
空范围映射至锚点行，不伪造前一行；空文件有一个逻辑行（第 1 行）；末尾 LF 创建一个空 EOF 行。
行范围与字符范围投影会丢失列信息；包含空尾行的整行范围转换后也可能丢失空尾行，不承诺范围双射。

仅 LF 推进行号。CRLF 中 CR 和 LF 都属于原行，LF 后的位置属于下一行。
单独 CR、U+2028/U+2029 不推进 Git 风格行号。每行的列只表示归属于本行的位置，不能越过 LF 映射到下一行。
组合字符 `e\u0301\u0308` 分别占用 UTF-16 1/1/1 单位和 UTF-8 1/2/2 字节，不合并成视觉字形。

## 错误

`SourceIndexError` 提供 `name`、`code`、`unit`、`value`，错误不携带源码内容。

- 非安全整数（小数、NaN、Infinity）：`INVALID_OFFSET`。
- 负数或超出 EOF：`OUT_OF_BOUNDS`。
- UTF-16 代理对内部：`INVALID_UTF16_BOUNDARY`。
- UTF-8 多字节字符内部：`INVALID_UTF8_BOUNDARY`。
- 非法行、列或反向范围：`INVALID_LINE`、`INVALID_COLUMN`、`INVALID_RANGE`。
- 输入含孤立高/低代理项：`INVALID_SOURCE_UTF16`，不以 U+FFFD 悄悄替换。

## web-tree-sitter 单位核验

原生 Tree-sitter 的 byte 坐标不能直接套用于 web-tree-sitter 的 JS API。
锁定 `web-tree-sitter@0.27.0`，使用 `Parser.parse(string)` 实测：

```text
source = 'const 中 = "😀";\r\nconst b = 中;'
source.length = 29
UTF-8 byteLength = 35
root.endIndex = 29
第一个 string 节点：startIndex=10, endIndex=14
对应 UTF-8 字节范围：[12,18)
```

因此 Adapter `tree-sitter/node-coordinates.ts` 将节点索引明确当作 UTF-16，经过 SourceIndex 转为 UTF-8 byte 与领域行范围。
Adapter 仅返回 `{ utf16Range, utf8ByteRange, lineRange }` 纯数据，不返回原生句柄。必须在 `withTree` 回调内，
使用该树对应原文的 SourceIndex 调用。本任务未实现作用域定位、编码自动探测或原生 C binding 适配。

真实 TS/TSX 测试固定非 ASCII 标识符、emoji、组合字符、CRLF、尾 LF，验证节点切片与行号。
依赖升级时必须重跑此契约测试，不能仅依据类型注释推测单位。
