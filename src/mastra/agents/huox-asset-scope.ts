import type { Processor } from '@mastra/core/processors';
import { materialToolName, ragToolName } from '../chat-asset-sources.ts';
import { chatMaterialTurn, hydrateMaterialReads, materialPrompt } from '../chat-attachment-turn.ts';
import { agentModel } from '../model-config.ts';
import { activityToolsForStep, isActivityTool, requireActivity } from '../tools/asset-activity.js';
import { continuedMaterialLabels, isShortContinuation, isSpecialistTool, recentDelegationTurn, selectedSpecialist,
  specialistLabel, userMessageText } from './huox-routing.ts';

export const huoxAssetScope = {
  id: 'huox-asset-scope',
  processInput({ messages }) {
    const turn = chatMaterialTurn.getStore();
    if (!turn) return messages;
    const incoming = turn.messageId ?? messages.filter(message => message.role === 'user').at(-1)?.id;
    const attachments = turn.attachments?.map(({ resourceId, fileName, mimeType, kind, sourceMessageId, pageCount, documentVersion }) => ({
      resourceId, fileName, mimeType, kind, sourceMessageId, pageCount, documentVersion,
    }));
    return messages.map(message => message.role === 'user' && message.id === incoming
      ? { ...message, content: { ...message.content, metadata: { ...message.content.metadata,
        ...(attachments && { attachments }),
        ...(turn.assetReference && { assetReference: turn.assetReference }),
        ...(turn.materialSourceMessageId && { materialSourceMessageId: turn.materialSourceMessageId }),
        ...(turn.privateInquiry && { materialPrivateInquiry: true }),
      } } }
      : message);
  },
  processInputStep({ stepNumber, steps, messageList, tools, activeTools, providerOptions, systemMessages, requestContext, runId }) {
    const turn = chatMaterialTurn.getStore();
    const user = messageList.get.input.db().filter(message => message.role === 'user').at(-1);
    const text = turn?.userText ?? (user ? userMessageText(user) : '');
    const selected = selectedSpecialist(text);
    const history = messageList.get.remembered.db();
    const previousTurn = recentDelegationTurn(history);
    const previous = previousTurn.writer ? [previousTurn.writer] : [...previousTurn.calls.keys()];
    const continuing = isShortContinuation(selected ? text.slice(text.indexOf('\n') + 1) : text);
    const target = selected ?? (continuing && previous.length === 1 ? previous[0] : undefined);
    const ambiguous = !selected && continuing && previous.length > 1;
    // A short continuation with the same source can recover the labels in the
    // previous real delegation, even when the new handoff omits them.
    if (stepNumber === 0 && turn?.inherited && turn.materialSourceMessageId && continuing && target) {
      const labels = continuedMaterialLabels(history, target, turn.materialSourceMessageId);
      if (labels.length) turn.continuedHandoff = { toolName: target, labels };
    }
    const attempted = target && steps.some(step => step.toolCalls.some(call => call.toolName === target));

    const available = activeTools ?? Object.keys(tools ?? {});
    const activity = !turn && !target && !ambiguous && !continuing && !previous.includes('agent-personal-inquiry')
      ? activityToolsForStep(requestContext, runId, user, history) : [];
    const names = available.filter(name => {
      if (isActivityTool(name)) return activity.some(allowed => allowed === name);
      if (name === materialToolName) return !!turn?.documents.length;
      if (isSpecialistTool(name)) return !ambiguous && (!target || (!attempted && name === target));
      return !turn || (turn.inherited && name === ragToolName);
    });
    const dailyAnalysis = /哪[几些]天|哪天|连续|逐日|每天|每日|周末|工作日|哪[几些]日|日期|空白日|筛选|which days/iu.test(text);
    const directCount = /多少|总数|数量|几[条个份]|占比|比例|分布|count|how many/iu.test(text);
    const activityTarget = stepNumber === 0 && activity.length > 0 && !/解释|分析原因|写|为什么|查证|帮我找|举例|内容|主题|总结|话题/iu.test(text)
      ? dailyAnalysis ? activity[1] ?? activity[0] : directCount ? activity[0] : undefined
      : undefined;
    const forced = target && !attempted ? target : activityTarget;
    if (activityTarget && names.includes(activityTarget) && requestContext && runId)
      requireActivity(requestContext, runId, activityTarget);
    const sourceFilter = /录音卡|自由创作|聊天沉淀|首页上传|今日选题|外部世界/u.test(text)
      && !/文字|音频|图片|文件|链接|类型/u.test(text);
    const activityHint = activityTarget === 'analyzeAssetActivity'
      ? '单日筛选的 code 必须以 d => 开头。有新增用 > 0，没有用 === 0。超过用 >，至少用 >=。' +
        (sourceFilter
          ? '本题按来源筛选，使用 d.bySource。录音卡用 d.bySource.recorder_card，自由创作用 d.bySource.free_create，聊天沉淀用 d.bySource.ai_chat，首页上传用 d.bySource.home_upload。'
          : '按类型看 d.byKind，比较音频与文字只写 d => d.byKind.audio > d.byKind.creative，允许零值。') +
        '去掉周末用 d.weekday > 0 && d.weekday < 6。跨日条件写完整函数体。'
      : activity.length === 2
      ? '个人资产统计调用一个工具。问周期总量和分布用 getAssetActivity。问哪几天、按天筛选、连续天数、周末或多个日期条件用 analyzeAssetActivity。单日条件写布尔函数，连续天数等跨日条件写完整函数体。超过用 >，至少用 >=，周末是 weekday 为 0 或 6。音频与文字比较用 d.byKind.audio > d.byKind.creative。'
      : '个人资产统计只调用 getAssetActivity。若需要逐日筛选，说明当前只提供周期总览。';
    const toolChoice = forced && names.includes(forced)
      ? { type: 'tool' as const, toolName: forced } : ambiguous ? 'none' as const
        : turn || target ? 'auto' as const : undefined;
    return {
      activeTools: activityTarget && names.includes(activityTarget) ? [activityTarget] : names,
      ...(activity.length > 0 && {
        systemMessages: [...systemMessages, { role: 'system' as const, content: (activityTarget
          ? '本步先调用 ' + activityTarget + '。按用户指定的天数传入 days，日期和时区由服务端确定。' +
            (activityTarget === 'analyzeAssetActivity' ? activityHint : '')
          : activityHint) +
          '必须先查再答。只引用本次工具结果和实际统计范围。录音卡看来源，全部音频看类型。只回答用户关心的指标，注明时区。' }],
      }),
      ...(toolChoice !== undefined && { toolChoice }),
      ...(!selected && previous.length > 0 && {
        systemMessages: [...systemMessages, { role: 'system' as const,
          content: '上一轮实际委派：' + previous.map(specialistLabel).join('、') + '。'
            + (ambiguous ? '本轮短指令可能指向不同任务，请用户指明需要续做哪一个。'
              : '续谈沿用原任务及子会话中的已交付结果，明确的其他任务重新分派。') }],
      }),
      // DeepSeek named tool choice requires disabled thinking throughout that turn.
      ...((target || activityTarget || steps.some(step => step.toolCalls.some(call => isActivityTool(call.toolName))))
        && agentModel.startsWith('deepseek/') && {
        providerOptions: { ...providerOptions, deepseek: { ...providerOptions?.deepseek, thinking: { type: 'disabled' } } },
      }),
    };
  },
  processLLMRequest({ prompt, activeTools, stepNumber }) {
    const turn = chatMaterialTurn.getStore();
    const latestUser = prompt.map(message => message.role).lastIndexOf('user');
    if (latestUser < 0) return;
    // Some OpenAI-compatible providers ignore a named tool choice. Keep the
    // instruction next to the question, only in the first provider request.
    if (!turn && stepNumber === 0 && activeTools?.length === 1 && isActivityTool(activeTools[0])) {
      const tool = activeTools[0];
      return { prompt: prompt.map((message, index) => index === latestUser && message.role === 'user'
        ? { ...message, content: [...message.content, {
          type: 'text' as const, text: '\n先调用 ' + tool + ' 获取真实数据。此步只发工具调用，收到结果后再回答。' +
            (tool === 'analyzeAssetActivity' ? '单日条件的 code 写成 d => 布尔表达式，仅保留用户明确要求的条件。' : ''),
        }] }
        : message) };
    }
    if (!turn) return;
    const hint = '本轮可用材料\n' + materialPrompt(turn.documents, turn.images)
      + (turn.privateInquiry ? '个人课题探索材料仅供原任务续谈，不得转交其他任务。' : '');
    const enriched = prompt.map((message, index) => index === latestUser && message.role === 'user'
      ? { ...message, content: [...message.content,
        { type: 'text' as const, text: hint },
        ...turn.images.map(image => ({ type: 'file' as const, data: image.url, mediaType: image.mediaType })),
      ] }
      : message);
    return { prompt: hydrateMaterialReads(enriched, turn) };
  },
} satisfies Processor;
