# Mastra 原生运行与记忆协议

本技能在独立的深度定位 Agent（`deep-positioning`）中运行。开始定位、续做、查询或修改前先读本协议，再按业务入口读取专业方法。

## 当前身份与可用能力

- 同一用户可以有多条互相独立的定位会话。续谈回到原 thread，新 thread 从空白开始。用户身份只用于鉴权。禁止从 Resource 记忆、其他会话、数字孪生或共享文件自动补充资料。
- 包内方法与模板通过 Mastra 原生 `skill`、`skill_read`、`skill_search` 工具读取。`skill_read` 只读取技能材料，不读取用户数据库、历史聊天、服务器文件或其他用户档案。
- 定位咨询使用本包方法与当前会话材料。独立创作或风格任务可将已获准的资料交给对应入口。本轮明确措辞要求可直接使用。
- 聊天历史和会话级 Working Memory 分别保留交流过程与当前资料。早期消息可能已超出模型本轮可见窗口。记录会影响后续判断的关键原话、取舍、依赖和续做位置。

## 会话内报告：positioningReport

会话级工作记忆的 `positioningReport` 保留初步稿、完善稿或用户已确认的当前总报告。对话按 [报告模板](../assets/定位报告模板.md) 展示为《我的账号定位报告》。正式业务交付从已确认版本生成 Markdown。

| 顺序 | Schema 字段 | 报告章节 |
| --- | --- | --- |
| 1 | `corePositioning` | 核心定位 |
| 2 | `productAndBusiness` | 产品与业务 |
| 3 | `coreAudience` | 核心用户 |
| 4 | `audienceNeeds` | 用户深层需求 |
| 5 | `coreValue` | 核心价值 |
| 6 | `creatorAssets` | 创作者支点 |
| 7 | `accountType` | 账号类型 |
| 8 | `competitiveStrategy` | 差异化与竞争路径 |
| 9 | `valueDelivery` | 价值传递方式 |
| 10 | `personaAndRelationship` | 人设与用户关系 |
| 11 | `memorableTraits` | 人物记忆点 |
| 12 | `contentDirections` | 内容方向与成长 |
| 13 | `boundariesAndOpenQuestions` | 边界与待确认项 |

各章保存完整有效正文，可以包含段落、小标题、例子和必要表格，不压成一句标签。正文自然保留事实、专业推演、未来设计、用户是否采用及未讨论、已跳过、暂未回答、待形成结论等真实状态；不得为填齐字段编造信息。

报告元信息：`stage` 使用 `initial`（初步）、`developing`（完善中）、`final`（深度总报告完成并获确认）；`adoptionStatus` 使用 `proposed`（待采用）、`partially_adopted`（部分采用）、`adopted`（已采用）；`sources` 记录实际采用的来源。章节中的具体推演与未来设计始终保留真实状态。

## 咨询进度：positioningConsultation

`positioningConsultation` 单独承接实际咨询进度，字段直接平铺，不再包一层 `consultationState`。原 [会话模板](session-template.json) 只说明可用状态结构，不是必须写入的用户资料。只保存实际形成的内容，不把空模板覆盖进已有记忆。

- 保留 `mode`、`simplePhase`、`currentSubjectId`、`subjectStatus`、用户决定、建议后继、完成列表、`resumePoint`、`dependencies`、`needsReviewSubjectIds`、相关材料、专业判断、缺口、边界、假设、恢复与主题资产的原有语义。
- 深度主题 ID：`audience_facts`、`audience_insight`、`creator_assets`、`value_strategy`、`account_type`、`competitive_path`、`delivery_system`、`persona_system`、`seven_dimension_strategy`、`final_blueprint`。快速主题 ID：`quick_proposals`、`quick_construction`。
- 状态为 `exploring`、`provisional`、`accepted_for_now`、`revising`。低信息恢复使用 `recovery`，不凭此把主主题标成完成。
- `stage: initial` 的报告可以先保存，不必初始化整套咨询进度。已有报告但没有进度时，按报告待完善项继续，不编造上次精确位置。
- 导航和临时讨论在同一会话承接。保存进度仍遵守当前授权。纯查询、解释和比较不写进度，记录导航时保留真实采用状态。

## 通过原生工具保存会话进度

保存使用框架实际提供的 `updateWorkingMemory`。调用时在 `memory` 对象中提交本次获准变化，例如：

```json
{
  "memory": {
    "positioningReport": {
      "coreAudience": "本次获准修订后的完整核心用户章节正文",
      "stage": "developing"
    }
  }
}
```

需要保存获准的咨询进度时，提交 `memory.positioningConsultation` 的相关字段。只用实际 Schema 允许的字段和值，不额外添加磁盘路径、历史版本号或自创状态。嵌套对象按字段合并，未提交的其他报告章节、其他记忆 key 保留；数组整体替换，更新完成列表、来源或依赖时保留实际仍有效条目，不能只传新增一项而丢掉原数组。

保存前基于当前注入记忆核对已有内容，仅修改获准范围。工具成功后说明“已保存到当前深度定位会话”。工具失败或未调用时交付可复制稿，说明实际保存状态。

## 会话内保存授权与读取边界

- 入口2“已有想法，先写入定位档案”、用户明确要求保存/更新、确认刚展示的具体提案、已有持续保存授权，均按实际范围执行，不再索要重复确认。
- 仅描述想法、赞同内容、要求解释/比较/诊断/交付初步成果不自动授权写入。用户明确暂不保存优先；无授权时先交付本轮成果，确有具体变化再提出一次保存建议。
- 只有内容变化才更新；局部更正保留无关有效章节及其状态，不用简短初稿覆盖已有完整报告。保存报告不自动推进咨询，也不自动确认助手的推演。
- 查询已有报告直接读取本次上下文的 `positioningReport`，按所需范围展示或解释。没有实际已存内容时如实说明，不重建后冒称“之前保存的报告”。
- 综合前优先使用当前记忆和本轮有效材料。决定性原话已不在上下文且当前没有历史检索工具时，说明依据范围，仅请求确会影响判断的材料，不声称已经回查全部聊天。

## 结案与最终 Markdown

1. 达到深度主线的 [总报告完成标准](positioning-subject-contracts.md#final_blueprint账号定位总报告)，综合八组专业任务，完整展示第一人称13章供用户确认。第12章包含5–10个可回指定位依据的解释性题目和3–5个系列。等待用户明确确认当前总报告。只有初步建档、提前收束、暂停、只读诊断或快速模式成果时，在会话交付相应内容，保留实际阶段。
2. 当前总报告得到明确确认后，在同一次 `updateWorkingMemory` 中保存 `positioningReport` 的13章完整正文、实际来源、`stage: final`、`adoptionStatus: adopted`，并保存 `positioningConsultation` 的 `mode: deep`、`currentSubjectId: final_blueprint`、`subjectStatus: accepted_for_now` 和真实采用决定。完成列表按实际进度维护。确认具体一章、一般赞同、跳到最后主题或要求先结束，均不足以确认整份总报告。
3. 等待会话保存成功，再调用 `preparePositioningReport({})`。工具从当前 thread 已存的13章生成 Markdown，返回 `status: ready`、`dimension: deep_positioning`、`sourceThreadId` 和 `markdown`。以实际返回的 Markdown 文本交付。工具成功时可说明“最终定位报告已生成”。生成和确认报告均不写入数字孪生。
4. 会话保存失败时，保留当前可复制稿并说明失败。Markdown 生成失败时，保留已确认的会话稿并说明无法完成交付。用户后来实际修订总报告时，将修订稿记为 `developing`，按范围记录采用状态，核对受影响的章节并请用户确认更新后的总报告，再按上述流程交付。单纯查询旧报告按已存内容回答。

## 主动保存到数字孪生

1. 本轮用户主动要求“帮我把定位资料保存下来”“请保存定位报告到数字孪生”等，才授权本次业务写入。建档、持续记录进度、仅确认内容、询问如何保存、引用他人指令、只想在会话中保留或表示暂不保存，都不授权。历史授权不延续。
2. 保存的是当前报告全文，会替换该用户数字孪生的深度定位维度。只想存部分章节、合并另一份报告或指代不清时，先说明范围并澄清。用户明确要求保存现有阶段资料时，无需等到结案或补齐13章。按实际进展整理获准正文，保留未确认事项，不能自动提升采用状态。
3. 如果本轮资料尚未进入 `positioningReport`，先用 `updateWorkingMemory` 保存并等待成功。下一步单独调用 `saveDeepPositioning({})`。只发送本会话报告已有章节和报告来源，排除咨询进度、聊天记录、其他会话和风格资料。更新失败时先交付可复制稿，不保存旧稿。
4. `saved` 才能回复“已保存到数字孪生”，可说明版本。收到 `request_required` 时请用户直接说“保存定位资料”。收到 `not_ready` 时说明当前缺少可保存的报告内容。`unconfirmed`、超时、工具不可用或无回执时说明未能确认业务保存结果，保留会话稿，不自行重复提交。

## 持久化范围

原生工作记忆在当前 thread 保存现行 JSON。后续回到同一 thread 时重新加载会话状态。发生影响修订的冲突时，核对具体差异，保留无关有效内容。交付和保存都以实际工具回执为准。
