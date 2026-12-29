# RAG 检索

Server 统一提供知识库入库、LangChain.js 切片、嵌入及检索。HuoX 通过 `RagClient` 请求 `POST /internal/v1/rag/query`，可信身份和取消信号沿用当前内部接口。

模型可以按指定资产 ID、资产类型和时间范围检索。工具返回原文证据及 UTF-16 位置，同一文档版本的重叠片段按实际内容合并，表头和图片作为辅助来源返回。历史消息保存引用信息。

聊天中的已引用材料沿用 `readChatMaterials`，根据任务意图读取概要、范围、查询命中或分页全文。Agent 不持有独立的知识库入库任务和向量数据。

运行 `pnpm typecheck` 和 `pnpm test` 验证请求、证据、身份传递及 Mastra 聊天运行时。实际索引和模型召回由 Server 测试环境验证。
