# HuoX 技能中文名

基于 Agent `origin/test@abce416`，本地开发分支 `codex/skill-display-names`。本次未部署。

## 来源和缓存

Agent 初始化时通过原生 `listSkills()` 加载已注册的创作技能和独立深度定位技能，读取 `name` 与 `metadata.display_name`。当前共 15 个不同技能，重复注册的同一技能合并。同名技能出现不同中文名时启动失败，避免不确定的覆盖顺序。缺少或无效的展示名不进入映射。

映射只在模块初始化时构建一次，整个进程共享。响应只进行内存查询，不读取后台 App 内容配置、数据库或技能文件。名称随技能包部署；修改文件后需重新启动进程加载，当前进程不会按请求热更新。

## 对外契约

仅以下 HuoX 接口新增 `skillNameZh: string | null`，保留英文标识：

- `POST /agent/api/agents/huox/stream`
- `POST /agent/api/agents/huox/observe`
- `GET /agent/api/memory/threads/{threadId}/messages?agentId=huox`

`skill` 从 `args.name` 识别技能，`skill_read` 从 `args.skillName` 识别。只有合法的技能标识才补字段。名称未知、包已移除或没有有效 `display_name` 时返回 `null`，App 回退展示英文；旧版本缺字段时同样回退。普通工具、正文以及缺少技能标识的片段不补字段。

字段与对应技能记录的 `toolName`、`toolCallId`、`args` 同级：

| 场景 | 字段位置 |
| --- | --- |
| 子 Agent 的技能事件 | `payload.output.payload.skillNameZh` |
| 委派的完成或待完成技能摘要 | `payload.result.subAgentToolResults[].skillNameZh`、`payload.result.subAgentPendingToolCalls[].skillNameZh` |
| 历史委派中的技能摘要 | `toolInvocation.result` 下上述数组中的 `skillNameZh` |
| 直接技能事件或历史记录 | 事件 `payload.skillNameZh` 或历史 `toolInvocation.skillNameZh` |

历史 `messages` 和 `uiMessages` 的对应记录使用同一映射。已有历史根据当前包的中文名展示，无数据库迁移或回填。独立 `deep-positioning` 接口未修改。

```json
{
  "toolName": "skill",
  "toolCallId": "skill-call",
  "args": { "name": "an-marketing" },
  "skillNameZh": "引流获客视频全流程"
}
```

沿用现有 `projectHuoxChunk`、`projectHuoxHistory` 展示链路，不改变事件数量、顺序、索引、原生续读 offset、消息标识或鉴权。`projectDelegationResult` 还被交付处理调用以保存失败摘要，默认保持不附加名称；只有对外响应调用启用名称补充，避免把展示字段带入存储或模型上下文。

## 验证

2026-12-22，Node 26.11.0 / pnpm 10.15.1：

- `pnpm typecheck` 通过。
- `pnpm test`：39 个文件、322 项通过。
- `pnpm build` 通过。
- 发布准备补充 `pnpm build --studio` 通过。
- 原生 Mastra HTTP 测试验证实时流、observe 回放与历史消息中的子技能中文名一致，覆盖正常完成和失败交付，确认模型请求与原始存储记录不包含新增展示字段。
- 定向用例验证 15 项技能来源、重复注册、冲突名称、无名称与未知技能、进程内缓存、嵌套与待完成调用、历史消息输出以及输入对象不被修改。
- 测试使用内存存储与模型/HTTP 替身；不是生产模型或共享 PostgreSQL 验收。首次完整测试因沙箱禁止本机监听出现环境失败，放行本机回环监听后全部通过。构建首次被 CLI 用户缓存目录权限阻止，放行后通过。

通过当前工作树 CodeGraph 核对 `projectHuoxChunk`、`projectDelegationResult` 的调用方，包含初始流、回放、历史和交付保存路径。App 客户端未修改，真机显示兼容性待联调。

Apifox 项目「花火AI」`8965877`、分支 `main` `8771298`，仅更新原有 [stream](https://app.apifox.com/project/8965877/apis/api-546347596)、[observe](https://app.apifox.com/project/8965877/apis/api-546347597)、[messages](https://app.apifox.com/project/8965877/apis/api-546347608) 的响应说明、Schema 和示例，标注本地候选、部署后生效。已回读核对，原方法、路径、请求、鉴权与错误响应保留。

## 测试发布准备

目标为阿里云账号 `1472289886746775` 的测试 ACK、namespace `ns-applications`、Deployment `huahuo-agent`。最近成功发布 [50958365790](https://github.com/kyriswu/huahuo-agent/actions/runs/50958365790) 已验证非 build-only 的 rollout 和 Service 冒烟，源码为 `abce416ed93d8ff61472bcdb98f1426150d52bf2`，镜像为 `huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-agent@sha256:4dcb942903ac4ffb36e41c228e653c8c93ec08e1dc7703a50464afb321efa4bd`。本次清单以此实际成功发布为基准。

本次没有 ENV、ConfigMap 或 Secret 键的新增、修改或删除，无额外人工配置准备。框架依赖、Skill 文件、模型配置和数据库结构均不变。Mastra 仍执行框架原生存储初始化，不能将启动描述为完全无数据库写入；本变更不增加迁移、回填或名称持久化。可按原流程回退上一摘要，保留已提交的会话数据。

发布须在本 PR 合入 `test` 并通过同 SHA 的 push Agent CI 后，从受保护 `main` 触发现有 Agent Kubernetes release。目标验证使用独立测试会话核对三个 HuoX 接口的中文名、英文标识和续读，发布前不声称目标实测通过。
