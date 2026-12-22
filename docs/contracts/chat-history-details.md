# 聊天历史补充字段：06、07、08

本文对应 Agent 分支 `codex/chat-history-details`。Agent 已实现下述读取和计时协议；Server 的资产关联写入、批量查询及 App 展示仍需配合实现。不是现有 Server 接口已经支持这些字段的声明。

历史入口保持 `GET /agent/api/memory/threads/{threadId}/messages?agentId=huox`，原生鉴权、排序、分页参数和消息 ID 不变。只对 HuoX 生效。无新增运行配置、模型调用或 Agent 数据库迁移；计时存入现有消息 metadata。

## App：读取历史

每条 assistant 消息新增顶层 `assetSave`；计时位于 `content.metadata`。示例（ID 为说明用占位符）：

```json
{
  "id": "assistant-message-id",
  "role": "assistant",
  "assetSave": {
    "status": "saved",
    "contentAssetId": "7c5373cd-78ed-4ff4-b948-078e851da949"
  },
  "content": {
    "metadata": {
      "huahuoTurn": {
        "runId": "native-run-id",
        "inputMessageId": "user-message-id",
        "startedAt": "2026-12-22T08:00:00.000Z",
        "finishedAt": "2026-12-22T08:00:10.000Z",
        "durationMs": 10000,
        "status": "completed"
      },
      "huahuoAgentCalls": [{
        "runId": "native-run-id",
        "toolCallId": "call-1",
        "agentId": "marketing",
        "startedAt": "2026-12-22T08:00:01.000Z",
        "finishedAt": "2026-12-22T08:00:08.000Z",
        "durationMs": 7000,
        "status": "completed"
      }]
    },
    "parts": []
  }
}
```

`parts` 仍返回原生消息正文和工具调用，上例仅省略展示。`huahuoTurn` 在本轮各条 assistant 消息中共享同一个运行信息；`huahuoAgentCalls` 只包含该消息中工具调用的记录。跨消息按 `runId` 聚合一轮，按 `(runId, toolCallId)` 去重调用，不按 `agentId` 合并。若有 `uiMessages` 表示，`assetSave` 同样位于消息顶层；其原生 metadata 布局沿用 Mastra UI 格式。

| assetSave.status | contentAssetId | App 行为 |
| --- | --- | --- |
| `not_saved` | null | 显示可沉淀按钮 |
| `saved` | UUID | 显示已沉淀，可打开对应资产 |
| `deleted` | UUID | 显示原资产已删除，走既有恢复/明确重新保存流程，不自动再创建 |
| `unknown` | null | 状态暂不可用，允许刷新；不得当作未沉淀或自动再次创建 |

资产状态由 Server 按当前用户实时返回，不写入 Mastra 消息作为永久副本。仅查询当前页 assistant IDs，DB/UI 两种表示去重后每批最多 100 条；总等待预算 2 秒，单次请求超时 1.5 秒，无自动重试。Server 未实现、异常、超时、返回关联不完整或不匹配时，未确认条目返回 `unknown`，历史消息仍正常返回。响应使用 `Cache-Control: no-store`。

计时 `status`：`running`、`completed`、`partial`、`failed`、`cancelled`、`suspended`、`incomplete`。时间为 UTC ISO 8601，耗时单位毫秒。开始事件的结束时间和耗时为 null；缺少可靠结束证据的调用也保持 null，不用 0 代替未知。没有计时字段的旧消息隐藏耗时或显示“暂无记录”，不根据相邻消息时间反推。

整轮口径：本次 Agent 输入处理开始，到生成结果进入输出收尾处理；包含父模型、工具、子 Agent 和重试，不含客户端网络、上传和 Server 排队等待，不含异步会话 summary 生成/上报，也不包含消息落库及其后的收尾工作。智能体调用口径：通过本地交接校验的委派开始，到委派完成回调，包含委派准备及子 Agent 执行。并行耗时不能相加当成整轮耗时。

当前提供父 HuoX 委派的各次智能体调用耗时，不包含智能体内部每一个 Skill、搜索、素材读取工具的计时。正常结束、部分输出、受控失败/取消均可保留计时；进程被强杀前未持久化的时间无法恢复。暂停不虚构完成时间，恢复执行属于新的 invocation 计时段，不能把它解释为跨暂停累计耗时。

## App：实时流与重新进入会话

SSE 新增两个原生自定义事件，数据在 `data`，不是 `payload`：

```json
{"type":"data-huahuo-turn","data":{"runId":"...","inputMessageId":"...","startedAt":"...","finishedAt":null,"durationMs":null,"status":"running"}}
```

```json
{"type":"data-huahuo-agent-call","data":{"runId":"...","toolCallId":"...","agentId":"marketing","startedAt":"...","finishedAt":null,"durationMs":null,"status":"running"}}
```

结束时同类型事件携带终态字段，App 更新同一条记录。运行期间可本地刷新秒数，收到终态后必须使用服务端 `durationMs`，不能用事件到达时间替代。SSE 断开不代表执行结束，仍使用原生 observe/abort 协议。

完整 observe 重放保留原生事件索引；若原生日志缺少输出收尾阶段的整轮事件，Agent 根据开始事件中的消息 ID，重新校验已保存消息的所属线程和用户，补充该轮终态。补充事件不伪造原生 index。App 按上述业务键更新，避免重放重复计数。

使用 `after` 从日志中间续读时，可能没有消息定位所需的 start/step-start；运行日志过期、持久化尚未完成或终态凭证不存在时，也可能没有补充事件。收到 finish 后如缺少终态计时，通过历史接口刷新；不得用重放发生时间补算。这不新增永久运行日志或恢复执行机制。

## Server：新增只读批量查询

Agent 将调用 **`POST /internal/v1/chat/message-assets/query`**，沿用现有 trusted-scope 身份头和 trace。不得从 body 接受 userId 决定所有权，也不得对外暴露内部接口。

请求：

```json
{"threadId":"native-thread-id","messageIds":["assistant-message-id"]}
```

响应：

```json
{
  "success": true,
  "data": {
    "threadId": "native-thread-id",
    "items": [{
      "messageId": "assistant-message-id",
      "assetSave": {"status":"saved","contentAssetId":"7c5373cd-78ed-4ff4-b948-078e851da949"}
    }]
  },
  "traceId": "existing-trace-id"
}
```

约束：

- threadId 和 messageId 为长度 1–255 的非空不透明字符串，兼容 Mastra 旧的非 UUID ID；资产 ID 为 UUID。每批 1–100 个消息 ID。
- response 的 threadId 必须相同，items 必须恰好覆盖请求中的每个消息，不能重复、遗漏或夹带其他消息。状态对象必须符合上表；不要返回整个资产内容。
- 按 `(userId, threadId, messageId)` 查询；只返回当前用户的关联。Agent 只会在原生历史接口授权成功后调用，403/404 等失败响应不会触发该查询。
- 关联必须结合资产当前删除状态读取；不得把已删除资产当作未沉淀。旧数据关联无法判定时返回 `unknown`。
- 这是读取操作，不创建关联、不触发修复或模型任务。故障沿用 Server 标准错误 envelope，Agent 降级为 unknown。

## Server 与 App：补齐资产创建关联和业务去重

建议在既有 **`POST /api/v1/content-assets`** 增加可选结构 `chatSource`，该写入扩展尚需 Server 实现。本功能针对 assistant 回复保存为创作资产：

```json
{
  "title": "回复标题",
  "sourceKind": "ai_chat",
  "assetKind": "creative",
  "chatSource": {"threadId":"native-thread-id","messageId":"assistant-message-id"},
  "parts": {"raw":"用户选择保存的回复正文"}
}
```

仍传既有 `x-idempotency-key`，成功响应沿用现有资产 DTO，App 读取 `contentAssetId` 后更新对应消息按钮。

Server 实施要求：

1. 校验 `chatSource` 只用于允许的聊天沉淀场景，来源是当前用户可访问的真实 assistant 消息。消息源属于 Agent，使用受信的 Agent 内网消息读取能力核验，不直连或修改 Mastra 表。具体校验调用应与 Server 实现一起联调。
2. 在同一事务内创建资产和来源关联。建议单独关联表存 `(user_id, thread_id, message_id, content_asset_id)`，前三列唯一；不要给所有 ai_chat 资产笼统增加 sourceId 唯一约束，因为聊天来源还包含其他资产类型。
3. 同一来源的重复请求或并发请求，即使用不同幂等键，也返回已有资产；失败事务不能留下“有标记、无资产”。已有内容如需修改走资产更新接口，不因重复点击创建第二份。
4. 已关联资产删除后保留关联和 deleted 状态；恢复资产复用原 ID。若产品需要“重新另存”，设计显式操作，不能隐式破坏唯一性约束。
5. 迁移前核对旧 sourceId 的真实含义和重复关联，仅在可证明对应关系时回填。不能以相似正文猜测消息归属，也不能把无法回填的旧资产当作从未沉淀。

本仓库未修改 Server。Server 需要自己的契约、事务/并发测试、迁移评审和部署；App 在 Server 上线后再启用带 chatSource 的保存请求，避免旧 Server 严格 body 校验拒绝未知字段。

## 联调与发布顺序

1. Server 实现关联写入、唯一性约束、批量读取及必要迁移，并完成跨用户、跨线程、并发重复保存、删除/恢复和旧数据测试。
2. Agent 发布本次代码。Server 可暂未接入，06 会明确 unknown；07/08 独立可用。无额外 Agent 表迁移或新配置。
3. App 接入 assetSave、两类计时事件和 metadata；Server 写入扩展就绪后携带 chatSource。
4. 端到端验证：保存→重开历史→已保存且同一资产；换幂等键/并发点击不新增资产；取消和失败不显示成功；同一智能体多次/并行调用不串记录；断线 observe 与重开历史的终态耗时一致；分页及用户隔离不变。

Agent 自动测试使用隔离模型、Server 和存储替身。替身契约通过不代表 Server 的新接口、真实模型和目标数据库联调已经完成。
