# 离线 SARIF fixtures

- `sarif-schema-2.1.0.json`：2026-09-22 从 https://www.schemastore.org/sarif-2.1.0.json 下载的完整 SARIF 2.1.0 draft-07 JSON Schema，保持原始字节。SchemaStore 提供的 OASIS SARIF schema；使用遵循原来源许可。
- SHA-256：`c96eb2d311c37b0a38cbd18c52d79a68f778bbd2d831abed7412d9850740f785`。
- `minimal.sarif`：由本地 SarifReporter 生成的单告警示例，可用作后续上传验收输入；不含真实密钥，路径为示例文件。离线 schema 验证通过不代表 GitHub 已上传或实际仓库告警已展示。
- Vitest 用 Ajv + ajv-formats 从本目录读取完整 schema，不解析网络 `$ref`，不下载 schema，不调用 GitHub API。另有 GitHub 子集断言检查规则索引、严重性、路径 URI、partialFingerprints 和删除行降级。
