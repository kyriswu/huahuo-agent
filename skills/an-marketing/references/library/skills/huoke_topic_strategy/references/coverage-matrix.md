# 获客选题能力覆盖矩阵

本页按 [创作意图与材料保真](../../../../creative-fidelity.md) 使用“事实／依据”要求：作者观点、情绪、普通人物故事和场景允许创作，不逐项核验或弱化；效果承诺、真实证明案例及可兑现商业承诺才核对依据。方法数量、选择权限和停止位置保持不变。

本文件用于核对业务决定与三阶段交互的覆盖关系。它不拥有运行路由，不复制到用户回复。当前验收以 [产品兴趣创作合同](../../../../product-interest-contract.md) 和当前入口为准，方法字段不构成全量扩张要求。

学生交互按G1-G8执行；P/Q/D/R记录策略、反馈、累计文案与修订责任，WF-01至WF-09细分专业判断，C0-C10组织内容生产。内部责任编号不增加用户步骤，不授权提前成稿。

## 九模块到三阶段

| Module | 专业判断 | 责任范围 | 当前成果 | 内部检查点 |
| --- | --- | --- | --- | --- |
| WF-01 | 完整资料标准化 | `method_portfolio` | `acquisitionContext`、Claims、精准用户三元组、冲突和边界 | P01-P02、P09 |
| WF-02 | 策略覆盖判断 | `method_portfolio` / 改选 | 用户点名意图、12 项范围、方法角色 | P03、P08；R01-R04 |
| WF-03 | 十一框架适配分析 | `method_portfolio` | `strategyAssessments[11]`、完整专项维度 | 十二卡中十一框架的 dimensionFindings |
| WF-04 | 主策略决策 | `method_portfolio` | `methodPortfolio[12]`、rank、tier、evidenceStatus | P04-P08 |
| WF-05 | 专属简报映射 | `method_discovery` | selectedMethodId、knownFields、questionBundle、想法入口 | Q01-Q10 |
| WF-06 | 事实一致性校验 | `topic_draft` | confirmed/inferred/designed/open、生成边界 | D12-D13 |
| WF-07 | 策略专属生成 | `topic_draft` | 唯一选题、选题强化十四法探索、必要信息原子化、方法结构、完整逐字稿、产品进入与 CTA | D01-D13 |
| WF-08 | 统一输出格式化 | `topic_draft` | finalRecommendation、0-3 人设候选、最终标签 | D14-D16 |
| WF-09 | 策略切换判断 | `revision` | changed、invalidated、preserved、resumePoint | R01-R08 |

| 交互阶段 | 对应业务模块 | 对应内容站点 |
| --- | --- | --- |
| P | WF-01~WF-04 | C0-C2，加上完整十二方法分析 |
| Q | WF-05 | 冻结 `strategyBrief` |
| D | WF-06~WF-08 | C3-C10，继承并复核 C0-C2 |
| R | WF-09 | 交稿核验后仅回实际受影响责任 |

分步 G1 产品理解获反馈后，G2 完整比较 WF-01 至 WF-04 的十二法判断，因为它们共同服务“让用户比较后选择方法”这个决定；内部模块记录仍分别保存输入、推理、产物和失效条件。事实核验下沉到每种方法和最终声明，不设置独立信任阶段或独立信任环节。

## 十二方法目录

| 顺序 | Method ID | 中文名 | Role | 专项合同 | 首轮表达 |
| --- | --- | --- | --- | --- | --- |
| 1 | `sensory_desire` | 欲望刺激 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 2 | `advantage_comparison` | 优势对比 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 3 | `extreme_test` | 极端测试·极限挑战 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 4 | `offer_benefit` | 优惠福利 | `conversion_framework` | 6 requiredFields + 专项分析维度 | 一段具体判断 |
| 5 | `selling_point_list` | 卖点清单 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 6 | `demand_creation` | 需求创造 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 7 | `authentic_persona` | 真情人设 | `conversion_framework` | 6 requiredFields + 专项分析维度 | 一段具体判断 |
| 8 | `value_reframing` | 价值塑造 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 9 | `element_replacement` | 元素替换 | `conversion_framework` | 5 requiredFields + 专项分析维度 | 一段具体判断 |
| 10 | `buyer_voice` | 买家口吻 | `conversion_framework` | 6 requiredFields + 专项分析维度 | 一段具体判断 |
| 11 | `relationship_care` | 为家人、朋友、恋人考虑 | `conversion_framework` | 6 requiredFields + 专项分析维度 | 一段具体判断 |
| 12 | `precise_user_capture` | 精准用户抓取 | `shared_foundation` | 场景、感受、欲望 + 专项分析维度 | 一段具体判断，并共同校准其余十一项 |

内部 `strategyAssessments` 只拥有前十一项稳定键。第十二项进入 `acquisitionContext.preciseUserCaptureAssessment` 和统一 `candidateComparison.methodPortfolio`；被选择时另有 `supportingConversionStrategyId`。

## 每张方法卡门禁

| Field | 覆盖目的 |
| --- | --- |
| `methodId/methodName/methodRole` | 保持目录和 11+1 原义 |
| `rank/tier` | 形成严格 1-12、2/7/3 相对排序 |
| `evidenceStatus` | 独立表达 supported/conditional/blocked，不被档位覆盖 |
| `analysisConclusion` | 把方法翻译成本用户的具体业务结论 |
| `dimensionFindings` | 覆盖该方法全部 requiredFields 和完整专项维度 |
| `topicSeed` | 十二项都给非空的具体方向；blocked 只给待验证或较小范围版本 |
| `recommendationReason` | 解释当前档位与取舍 |
| `riskBoundary` | 尚未确认的事实与实际执行限制；不生成独立风险栏目 |
| `upgradeRequirements` | 说明补什么会提升排序或可执行性 |
| `sourceRefs` | 绑定当前输入或当前 Workspace 来源 |

## 输入资料覆盖

| Input | 分析动作 | 影响 |
| --- | --- | --- |
| 产品/服务 | 确认用途、交付对象、真实能力和边界 | 所有方法、最终承诺 |
| 目标用户 | 拆身份、阶段、触发场景、问题和欲望 | 精准用户、方法动机 |
| 卖点与收益 | 区分特性、直接收益、长期状态 | 欲望、清单、价值等 |
| 痛点、需求与顾虑 | 判断具体需求、欲望、问题或不行动原因 | 排名与本条产品吸引理由 |
| 竞品与普通方案 | 核验可比性、来源和公平条件 | 对比、需求创造、替换 |
| 价格与活动 | 核验当前价格、福利、门槛、时效和稀缺 | 优惠、价值、CTA |
| 数据与测试 | 保留范围、时间、条件、结果和可复现性 | 极端、对比、声明边界 |
| 案例与评价 | 核验身份、原话、权限和代表范围 | 买家、关系、风险 |
| 创作者材料 | 区分真实身份、经历、观点和可公开范围 | 真情人设、可选融合 |
| 业务目标与 CTA | 每条完整稿检查动作适用性，适用时选择主要动作，不适用或相关限制未核验时保留无引流落点 | 连接产品兴趣与可兑现下一步 |
| 偏好与边界 | 处理隐私、行业、健康、安全和表达禁区 | 所有方法与人设 |

## 三阶段业务门禁

### method_portfolio

- 已有产品继承；分步先在 G1 给产品与用户的实质判断并取得反馈，再在 G2 形成 P，不插入额外画像确认。
- 分步比较或明确要求报告时展示 12 种方法判断；完整一次保留内部完整比较，以已知事实收窄并采用，不默认附过程报告。
- tier 数量恰好 2/7/3；rank 1-12 唯一。
- 排名由当前用户材料产生；跨行业第一档应随事实变化。

### method_discovery

- 只深挖用户选择的方法。
- Agent 先给需求、优势、机制与依据分析、关键假设和理由，再通过 questionBundle 集中征求看法；分步等待适用反馈；完整一次在已知事实范围内部完成判断，真正阻断才补问，已知项不重问。
- 每题允许不知道/不确定/交给 AI，并有用户自己的想法入口。

### topic_draft

- 核心商业反馈与时效选择按授权处理后形成唯一结果；同一未知不反复追问。
- 创意缺口由 Agent 直接设计；事实缺口缩小说法或待核实。
- 选题强化十四法逐项打开选题可能，但不在探索方法内部评分、排名或替用户决定。
- 必要信息原子化按产品兴趣、理解和可信依据选择信息，允许短稿及本轮筛选压缩；保护关键事实限定、必要证据和指定内容，无最低数量或全量融入要求。
- G7形成完整初稿并核验产品兴趣、事实与适用结尾动作；G8调用完整开头方法，分步给四十八案、选定后直接交完整终稿，一次内部生成、检查、择优整合后交终稿。
- 专项开头、道具与情境设计按明确请求使用独立技能。
- 选题、方法、具体用户、产品作用、完整逐字稿与结尾动作互相接得上；每条完整稿的结尾动作或无引流落点符合产品兴趣合同的适用边界。
- 正文人设建议为 0-3 条、有当前 Workspace 来源、可跳过；无相关材料时为空。开头及道具参考授权受众信息，禁用个人语言风格及其摘要；情境按同源授权规则。

### auto_full_pipeline

- 完整一次在本条授权范围内部采用，完成G8开头生成、检查、择优与整合后交完整终稿；不认定未知事实，未授权时效调整保留原题，用户指定内容优先。
- 从产品找方向时，十二种方法仍完整分析并严格 2/7/3；主推荐作为暂定 selectedMethodId，结合用户反馈修正。已有方向继承，不以一次性为由省略适用判断。
- C0-C10按实际适用责任记录；C6仅明确局部扩写，C7-C9按内容需要使用，不为凑记录执行。
- 十二法、十四法与必要信息方法必须实际完成，不以记录字段代替专业工作。

## 人设融合覆盖

每条候选至少保存：

```yaml
sourceRef: current_workspace_source
sourceFact: accurate_source_fact
fitReason: why_it_fits_this_topic
insertionPoint: where_to_use_it
expressionValue: what_it_adds
suggestedExpression: designed_not_historical_quote
privacyBoundary: privacy_and_public_use_limit
requiresConfirmation: true | false
```

候选只增强表达，不决定初稿完成。`authentic_persona` 是可选转化框架；初稿后的人设融合是跨框架可选增强，二者不合并。

## 事实补全覆盖

| 用户回答 | 可补全 | 不可补全 |
| --- | --- | --- |
| 不知道/不确定 | 标题、角度、结构、工作假设、未来验证、建议画面 | 真实身份、资质、价格、证明案例、数据、评价、本人实际履历、实际关系、授权、已发生结果 |
| 没有想法 | Agent 选择主观点和表达路线 | 伪造用户价值观或原话 |
| 交给 AI | 当前范围内的创作设计与有依据的推断 | confirmed 事实 |

一次集中回答后不再就同一缺口重复追问。

## 用户资料与续做

只使用当前授权项目和任务中的资料。成果与进度保存遵循 [本地进度协议](../../../../continuity.md)，定位与风格维护遵循各自协议。保留实际采用、尚待选择、已完成成果、依赖和恢复位置；不承诺跨设备自动同步，不串用其他学生或项目资料。
