# 获客方法与成果对应参考

本参考把方法判断与当前成果对应起来。方法名称、角色和专项字段按 [十二法合同](strategy-fit-contracts.md) 处理；任务范围、主动分析反馈、必要信息和结尾动作遵循 [产品兴趣合同](../../../../product-interest-contract.md) 与 [任务入口](../../../../task-entry.md)。内部记录不代替专业判断，也不展示为学生字段表。


## 阶段一：比较 12 种方法、分档与排序

阶段一接收本轮输入及 Workspace/Profile 中相关材料，首轮一次性完成 11 类转化策略和 `precise_user_capture` 的完整分析。需要找方向时，偏好或某一方法领先不能省略其他方法判断；已有明确方向则继承，不为追踪重跑十二法。

| 必须追踪的决定 | 当前字段 | 当前成果 | 用户侧落点 |
| --- | --- | --- | --- |
| 本轮产品、对象、目标和边界 | `acquisitionContext` | `acquisitionContext` | S1-01 本轮基础信息 |
| Workspace/Profile 与本轮输入来源 | `sourceRefs` | `acquisitionContext.sourceRefs` | S1-02 信息来源 |
| 冲突、未知与待确认事实 | `conflicts/missingFields` | `conflicts`、`missingFields` | S1-03 冲突与未知 |
| 精准用户抓取的具体场景 | `methodPortfolio[methodId=precise_user_capture].requiredFields.specificSituation` | `methodPortfolio` | S1-04 具体场景 |
| 精准用户抓取的当下感受 | `methodPortfolio[methodId=precise_user_capture].requiredFields.currentFeeling` | `methodPortfolio` | S1-05 当下感受 |
| 精准用户抓取的真实欲望 | `methodPortfolio[methodId=precise_user_capture].requiredFields.realDesire` | `methodPortfolio` | S1-06 真实欲望 |
| 三元组分别成立且互不替代 | `methodPortfolio[methodId=precise_user_capture].dimensionFindings.requiredFieldFindings` | `methodPortfolio` | S1-07 三元组完整性 |
| 首轮完整运行 11 类转化策略 | `methodPortfolio[methodRole=conversion_framework]` | `methodPortfolio` | S1-08 十一类完整性 |
| 12 项方法数量和稳定标识唯一 | `methodPortfolio.methodId` | `methodPortfolio` | S1-09 十二项组合完整性 |
| 方法名称与角色 | `methodName/methodRole` | `methodPortfolio` | S1-10 方法名称与角色 |
| 11 类原专项字段逐项保留 | `requiredFields` | `methodPortfolio.dimensionFindings.requiredFieldFindings` | S1-11 专项字段完整性 |
| 各方法完整分析维度逐项有判断 | `dimensionFindings` | `methodPortfolio` | S1-12 完整维度判断 |
| 事实可用状态 | `evidenceStatus` | `methodPortfolio` | S1-13 支持条件与阻断 |
| 结合当前资料的完整分析结论 | `analysisConclusion` | `methodPortfolio` | S1-14 分析结论 |
| 每项可形成的安全选题种子 | `topicSeed` | `methodPortfolio` | S1-15 选题种子 |
| 推荐或不优先的具体原因 | `recommendationReason` | `methodPortfolio` | S1-16 推荐理由 |
| 仍未确认的事实与执行限制 | `riskBoundary` | `methodPortfolio` | S1-17 事实与执行限制 |
| 哪些新信息可改变当前结论 | `upgradeRequirements` | `methodPortfolio` | S1-18 升级条件 |
| 每项判断的来源 | `sourceRefs/dependsOnClaimIds/dependsOnFieldRefs` | `methodPortfolio` | S1-19 方法来源 |
| 1-12 名唯一且无并列 | `rank` | `methodPortfolio` | S1-20 完整排序 |
| 第一档 2 项、第二档 7 项、第三档 3 项 | `tier` | `methodPortfolio` | S1-21 二七三分档 |
| 分档不覆盖事实状态 | `tier/evidenceStatus` | `methodPortfolio` | S1-22 分档与事实状态边界 |

### 阶段一不变量

- `methodPortfolio` 恰好 12 项，其中 11 项 `conversion_framework`、1 项 `shared_foundation`。
- `precise_user_capture` 的排名只表示是否适合作为本轮主导共鸣角度；无论排在哪一档，它始终作用于全部 11 类策略。
- `blocked` 不等于静默删除。允许的 `topicSeed` 仅限 `validation_only` 或 `reduced_claim`；不能把缺失依据的效果承诺、真实案例或越界商业承诺写成已成立内容；普通故事与情绪不因此阻断。
- 分步或明确策略报告时展示十二法判断；完整一次保留内部完整比较并以已知事实收束，不额外展示商业分析或候选报告。内部字段和逐项检查不公开。
- 用户只能把 `supported` 或 `conditional` 方法直接带入下一阶段。选择 `blocked` 方法时，下一阶段只能围绕其升级条件提问；状态没有解除前不得生成原承诺版本。

## 阶段二：选择一个方向并集中补问

阶段二围绕一个主导方法，先由 Agent 给出需求、优势、作用机制和可信依据判断；缺失处提出具体假设，再集中请用户认可、修正或补充，不要求用户从空白问题开始分析。完整一次内部按已知事实处理判断，真正阻断才补问；已有反馈或当前委托则继承。用户可以回答“不知道”“不确定”“没有”，这些回答必须被保留为明确状态，不能被改写成已确认事实。

| 必须追踪的决定 | 当前字段 | 当前成果 | 用户侧落点 |
| --- | --- | --- | --- |
| 用户选择的主导方法 | `strategyBrief.selectedMethodId` | `strategyBrief` | S2-01 所选方向 |
| 所选方法名称、角色、原排名和状态 | `candidateComparison.methodPortfolio[methodId=strategyBrief.selectedMethodId]` | `candidateComparison.methodPortfolio` | S2-02 选择快照 |
| 精准用户抓取被选为主导角度时的支撑策略 | `strategyBrief.supportingConversionStrategyId` | `strategyBrief` | S2-03 支撑转化策略 |
| 所选方法不可压缩的专项字段 | `candidateComparison.methodPortfolio[methodId=strategyBrief.selectedMethodId].dimensionFindings.requiredFieldFindings` | `candidateComparison.methodPortfolio` | S2-04 专项字段 |
| 已有信息与来源 | `strategyBrief.knownFields/inferredFields` 与所选卡 `sourceRefs` | `strategyBrief`、`candidateComparison.methodPortfolio` | S2-05 已知信息 |
| 真正缺失且影响结论的字段 | `strategyBrief.missingFactualFields` | `strategyBrief` | S2-06 缺失信息 |
| 分析与假设后的集中反馈问题 | `strategyBrief.questionBundle` | `strategyBrief` | S2-07 集中补问 |
| 用户自己的观点和新想法入口 | `strategyBrief.userIdeaPrompt` | `strategyBrief` | S2-08 用户想法 |
| 用户回答及“不知道/不确定/没有” | `strategyBrief.userAnswers` | `strategyBrief` | S2-09 回答状态 |
| AI 可补的创意建议 | `strategyBrief.creativeOpenings/aiWorkingAssumptions` | `strategyBrief` | S2-10 AI 建议 |
| AI 不可补造的事实 | `strategyBrief.unresolvedPrivateFacts`、`evidenceValidation.prohibitedClaims` | `strategyBrief`、`evidenceValidation` | S2-11 事实边界 |
| 回答后更新的方法状态和可做方向 | 所选 `methodPortfolio` 卡的 `evidenceStatus/topicSeed` | `candidateComparison.methodPortfolio` | S2-12 更新结论 |
| 进入结果生成的条件 | `strategyBrief.questionBundle/userAnswers` | `strategyBrief` | S2-13 生成就绪度 |

### 阶段二不变量

- 先展示关键分析与假设，问题集中提出；已有反馈不重问。商业反馈可与原题后的时效选择同轮征求但分别记录，方向同意不升级事实。
- AI 可以发展角度、结构、人物、经历、对白、场景和情绪，忠于作者力度；不能伪造效果、真实客户案例、实验或研究作证明，也不编造价格、服务、授权等可兑现商业承诺。
- 用户选择 `precise_user_capture` 时，`supportingConversionStrategyId` 必填，且必须指向一项当前未被阻断的转化策略。
- 用户选择 `authentic_persona` 时，其人物身份表达、经历叙述、情绪、转折、产品进入方式和当前实践在本阶段属于核心专项字段，不能推迟到可选人设融合时再补。
- 新回答若会改变其他方法的事实依赖，只重算受影响项并更新排名；不重跑无关信息收集。

## 阶段三：智能补全、逐字稿与可选人设融合

阶段三把用户事实、Workspace/Profile 材料、明确推断和 AI 建议分层合并，先执行选题强化探索与必要信息原子化，再交付基于所选方法的完整逐字稿。人设候选只使用真实材料。

| 必须追踪的决定 | 当前字段 | 当前成果 | 用户侧落点 |
| --- | --- | --- | --- |
| 用户事实、来源事实、推断与建议分层 | `evidenceValidation.confirmedClaims/inferredClaims/designedElements` | `evidenceValidation` | S3-01 补全层级 |
| 未知项的处理方式 | `strategyBrief.aiWorkingAssumptions/unresolvedPrivateFacts` | `strategyBrief` | S3-02 未知处理 |
| 所选方法的最终分析结论 | `finalRecommendation.coreViewpoint/contentPromise` | `finalRecommendation` | S3-03 最终结论 |
| 主导方法及支撑转化策略 | `finalRecommendation.selectedMethodId/supportingConversionStrategyId` | `finalRecommendation` | S3-04 方法组合 |
| 精准用户抓取三元组进入结果 | `finalRecommendation.preciseUserCapture` | `finalRecommendation` | S3-05 用户共鸣入口 |
| 方法原骨架完整进入内容路线 | `finalRecommendation.methodSpecificStructure` | `finalRecommendation` | S3-06 方法骨架 |
| 选题强化十四法、必要信息、完整初稿 | `finalRecommendation.contentDevelopment/finalRecommendation.copyDraft` | `finalRecommendation` | S3-07 完整逐字稿 |
| 每条完整稿检查动作适用性，适用才有明确主动作，受相关限制时保留无引流落点 | `finalRecommendation.cta` | `finalRecommendation` | S3-08 具体下一步 |
| 仍需确认的事实和改判条件 | `finalRecommendation.risks/falsifiers` | `finalRecommendation` | S3-09 拍前确认 |
| Workspace/Profile 人设材料检索范围 | `evidenceValidation.personaFusionSuggestions[*].sourceRef` | `evidenceValidation.personaFusionSuggestions` | S3-10 人设材料来源 |
| 有真实来源的人设融合候选 | `evidenceValidation.personaFusionSuggestions` | `evidenceValidation.personaFusionSuggestions` | S3-11 人设融合建议 |
| 每项候选的来源、放置位置、作用和隐私边界 | `personaFusionSuggestions[*].sourceRef/insertionPoint/expressionValue/privacyBoundary` | `evidenceValidation.personaFusionSuggestions` | S3-12 候选说明 |
| 用户采纳、修改、拒绝或跳过 | `evidenceValidation.personaFusionStatus` | `evidenceValidation` | S3-13 用户决定 |
| 应用用户决定后的最终结果 | `finalRecommendation` | `finalRecommendation` | S3-14 最终结果 |
| 尚需验证但不阻碍安全使用的事项 | `finalRecommendation.unresolvedPrivateFacts/risks/falsifiers` | `finalRecommendation` | S3-15 后续验证项 |

### 阶段三不变量

- “不知道”或“不确定”不能让流程无限追问。原方向仍成立时，创意部分由 Agent 给建议，未知事实改成待验证设计或只讲已确认范围。若新事实推翻产品机制或核心判断，只复核相关方向并提出替代判断，按产品兴趣合同征求反馈；明确不问时按原例外处理，不重复询问无关已确认项。
- 选题强化十四法是选题探索，不能用评分、排名或唯一版本结论替代逐法碰撞；最终选题的收束属于阶段三整体决策。
- 必要信息原子化按需向下或向上探索，再围绕产品兴趣选择、去重与组织。无最低数量和全量融入要求，可按本轮篇幅压缩；保护关键事实、适用条件、必要证据与用户指定内容。完整稿及完整备选稿按产品兴趣合同检查结尾动作适用性；适用时安排一个明确主动作，不适用或相关限制未核验时保留无引流落点，不以评论兜底。
- 完整初稿在G7形成并核验，正文保留自然起始文字与适用结尾动作；G8调用独立开头完整方法生成十六法四十八案并整合，分步选后交终稿，一次内部择优交终稿。
- 保存真实完成的选题、必要信息、大纲、初稿，以及G8开头候选、采用和完整终稿；不登记道具、情境或视听整合为必经成果。
- 逐字稿必须在人设融合之外已经完整可用。没有强相关 Workspace/Profile 材料时，可创作本条故事也可不加人设；不伪造效果或真实证明案例。
- 人设融合候选必须有 `sourceRefs`，并说明放入哪里、增加什么辨识度以及隐私或公开边界。
- 可选人设融合不是独立获客方法，也不是独立信任环节；它不能改变所选方法的核心因果骨架，除非用户明确重新选择方法。
- 文案采用结果保留一个清楚版本。只记录实际完成的选题、信息、大纲和初稿；独立专项成果仅在另有请求且实际完成后记录。事实与创作的身份在内部保持清楚，对学生用自然语言说明必要缺口。

## 三阶段执行不变量

- 从产品找方向时，顺序为主动四维分析与十二法初步方向 -> 核心商业反馈及原题后的时效选择 -> 必要信息逐字稿、结尾引导。已有方向继承有效判断；局部任务按约定范围停止。
- 阶段一未产生完整 12 项 `methodPortfolio` 时，不得要求用户先凭方法名称盲选。
- 阶段二未记录用户选择和回答状态时，不得把 AI 建议写成用户事实。
- 文案责任按G3-G7执行，不另加固定确认口令或独立证据、过程、故事环节。
- 用户修改产品、目标对象或业务目标时，重新执行阶段一；仅补充所选方法材料时，从阶段二受影响字段继续。
