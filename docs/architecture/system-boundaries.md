# huahuo-agent 系统边界与服务交互

## 目标

`huahuo-agent` 是花火 AI App 的独立 Agent 服务，负责模型调用、工具、记忆和工作流。
`huahuo-server` 管理用户、笔记、文件和知识库，并提供授权后的检索结果。


## 服务职责

### huahuo-server

- 用户、身份认证、租户和权限判定。
- 笔记、文章、知识库、订阅和分享等业务实体。
- 文件资产、对象存储地址和原始文件元数据。
- 验证 Agent 请求的身份，通过受信入口传递用户与会话标识。
- 提供私有知识库检索 API，负责可见性校验和索引选择。

### huahuo-agent

- Mastra Agent、Tool、Workflow、Memory 和运行状态。
- 聊天历史、thread/resource 关联和上下文裁剪。
- 将知识库查询与已验证的用户上下文传给 Server。
- 提供独立的切片、Embedding 和入库状态验证工具。
- 通过 API/SSE 提供 Agent 调用和流式结果。

## 可信边界

```text
客户端
  -> 受信入口调用 Server 验证用户和会话
  -> Agent 将受信身份写入 Mastra 请求上下文
  -> Agent 知识库工具调用私有 Server RAG API
  -> Server 校验权限并检索活跃索引
```

知识库工具接收查询文本、检索模式、数量上限和可选的资产与时间筛选。Server 根据受信用户与会话决定授权范围。

## 服务交互

### 知识库入库

知识库入库与恢复检查由 huahuo-server 统一负责。详见 [RAG 检索](rag-implementation-plan.md)。

### Agent 请求

1. 受信入口传入已验证的用户与会话，Agent 用用户身份限制 Mastra Memory 的资源范围。
2. Agent 通过 Mastra Memory 读取当前身份和会话可见的历史。主模型优先保留最近的完整轮次，旧历史按 48,000 个序列化字符裁剪，当前轮另计。折叠处保留位置，同一会话的用户文字和实际答复可以按轮回读。私有课题由原专项回顾。
   - 当本轮工具调用全部是成功的历史回查时，后续模型请求保留本轮问题和全部工具结果，近期历史预算缩到 6,000 个字符。上一轮更长时保留到能容纳该轮，仍以 48,000 为上限。其他工具、读取报错和下一轮提问沿用原窗口。检索结果的 `truncated` 表示命中的单条消息是否被截短，`beforeTurn` 用于向前翻页。
   - 主助手索取补充材料时，可在该轮登记要执行的操作及指定的交付语言。紧邻的下一轮将任务与用户提交内容分别传给模型，原始用户消息照常保存。已选材料按任务检索或分页读取，保留原文、版本和续读位置。
3. 知识库工具通过 `RagClient` 调用 Server，沿用请求身份和取消信号。
4. Server 返回排序后的文本片段、来源和检索元数据，Agent 将结果交给模型。

## 目录职责

```text
src/mastra/
  Agent、Tool、Workflow 和 Memory 注册

src/server/
  Server HTTP 客户端、检索契约和模型证据整理

src/extensions/huahuo/
  花火配置、默认组合、事件名称和服务地址适配
```

只有存在真实用例或适配器时才新增文件，不提前创建空的 domain、repository 或 service 层。

## Mastra 集成边界

Agent、Tool、Workflow、Memory、认证中间件和 Studio 路由在运行时集成层使用 Mastra。
工具入口从框架上下文提取已验证的花火身份，将身份、业务参数和取消信号传给 Server 客户端。
业务用例、契约、存储适配器、配置和 Server 客户端可独立加载。
`test/framework-boundaries.test.ts` 在 CI 检查这些模块的直接和间接 Mastra 导入。

## 记忆与 RAG 的边界

Mastra Memory 保存对话消息、thread/resource 关联和用户工作记忆。Server 的 RAG 存储保存
文档切片、索引版本和检索元数据。
