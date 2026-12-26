import { z } from 'zod';
import { REPROCESS_PART_KEY, type Processor } from '@mastra/core/processors';
import type { ChunkType } from '@mastra/core/stream';
import type { RequestContext } from '@mastra/core/request-context';
import { materialToolName, ragToolName } from '../chat-asset-sources.ts';
import { chatMaterialTurn, hydrateMaterialReads, materialPrompt } from '../chat-attachment-turn.ts';
import { agentModel } from '../model-config.ts';
import { activityToolsForStep, asksAttachmentCount, asksSourceDates, isActivityTool, isSourceFilter, requireActivity } from '../tools/asset-activity.js';
import { asksRecordingStatus, recordingToolName, recordingUnavailable } from '../tools/recording-status.js';
import { continuedMaterialLabels, isShortContinuation, isSpecialistTool, recentDelegationTurn, selectedSpecialist,
  specialistLabel, userMessageText } from './huox-routing.ts';

const emptyRagOutput = z.object({ type: z.literal('json'), value: z.object({ results: z.tuple([]) }) });
const materialAnswers = new WeakMap<RequestContext, { runId: string; answer: string }>();

export const materialAnswerGuard = {
  id: 'huox-material-answer',
  async processOutputStream({ part, requestContext, state }) {
    const recording = chatMaterialTurn.getStore()?.recording;
    const querying = recording && recording.runId === part.runId;
    if (querying) {
      // Hold the fallback until we know whether this step actually called the tool.
      if (part.type === 'text-delta' && !recording.answer) {
        state.pending = { ...part, payload: { ...part.payload, text: recordingUnavailable } };
        return null;
      }
      if (part.type === 'step-finish' && state.pending) {
        const pending = state.pending as ChunkType;
        delete state.pending;
        if (!recording.answer && part.payload.stepResult.reason !== 'tool-calls') {
          state[REPROCESS_PART_KEY] = part;
          return pending;
        }
      }
    }
    if (part.type !== 'text-delta') return part;
    const fixed = requestContext && materialAnswers.get(requestContext);
    const answer = querying ? recording.answer
      : fixed?.runId === part.runId ? fixed.answer : undefined;
    if (!answer) return part;
    if (state.delivered) return null;
    state.delivered = true;
    return { ...part, payload: { ...part.payload, text: answer } };
  },
} satisfies Processor;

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
    const recording = turn?.recording;
    if (recording && runId && requestContext) {
      if (stepNumber === 0) recording.runId = runId;
      const first = stepNumber === 0 && recording.runId === runId;
      return {
        activeTools: first ? [recordingToolName] : [],
        toolChoice: first ? { type: 'tool' as const, toolName: recordingToolName } : 'none' as const,
        systemMessages: [...systemMessages, { role: 'system' as const, content: first
          ? '先调用 getRecordingStatus，参数为空对象。' : '只复述工具返回的答复。' }],
        ...(agentModel.startsWith('deepseek/') && {
          providerOptions: { ...providerOptions, deepseek: { ...providerOptions?.deepseek, thinking: { type: 'disabled' } } },
        }),
      };
    }
    const hasAttachment = turn
      ? turn.images.length > 0 || turn.documents.some(document => document.label.startsWith('附件'))
      : user?.content.parts.some(part => part.type === 'file');
    const countTarget = hasAttachment && (!turn?.inherited || /(?:上次|上轮|上一轮|之前|刚才|上面)的?附件/u.test(text));
    const missing = asksAttachmentCount(text) && !countTarget ? '我这边没收到附件，发过来我再帮你数。'
      : !turn?.privateInquiry && !hasAttachment && asksRecordingStatus(text) ? '请先引用要查询的那条录音，我再帮你看处理进度。' : undefined;
    if (requestContext && runId && !selected && missing) {
      materialAnswers.set(requestContext, { runId, answer: missing });
      return { activeTools: [], toolChoice: 'none' as const,
        systemMessages: [...systemMessages, { role: 'system' as const, content: missing }] };
    }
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
    const recent = steps.slice(-2);
    const exhaustedSearch = recent.length === 2 && recent.every(step => step.toolResults.length > 0
      && step.toolResults.every(tool => tool.toolName === ragToolName && emptyRagOutput.safeParse(tool.output).success));
    const names = available.filter(name => {
      if (name === ragToolName && exhaustedSearch) return false;
      if (name === recordingToolName) return false;
      if (isActivityTool(name)) return activity.some(allowed => allowed === name);
      if (name === materialToolName) return !!turn?.documents.length;
      if (isSpecialistTool(name)) return !ambiguous && (!target || (!attempted && name === target));
      return !turn || (turn.inherited && name === ragToolName);
    });
    const dailyAnalysis = /哪[几些]天|哪天|连续|逐日|每天|每日|周末|工作日|哪[几些]日|日期|空白日|筛选|which days/iu.test(text);
    const directCount = /多少|总数|数量|几[条个份]|占比|比例|分布|count|how many/iu.test(text);
    const search = /帮我找/u.test(text) && !asksSourceDates(text);
    const activityTarget = stepNumber === 0 && activity.length > 0 && !search
      && !/解释|分析原因|写|为什么|查证|举例|内容|主题|总结|话题/iu.test(text)
      ? dailyAnalysis ? activity[1] ?? activity[0] : directCount ? activity[0] : undefined
      : undefined;
    const forced = target && !attempted ? target : activityTarget;
    if (activityTarget && names.includes(activityTarget) && requestContext && runId)
      requireActivity(requestContext, runId, activityTarget);
    const activityHint = activityTarget === 'analyzeAssetActivity'
      ? '单日筛选的 code 必须以 d => 开头。有新增用 > 0，没有用 === 0。超过用 >，至少用 >=。' +
        (isSourceFilter(text)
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
    if (turn?.inherited && activeTools?.length === 0 && asksAttachmentCount(turn.userText)) return;
    const latestUser = prompt.map(message => message.role).lastIndexOf('user');
    if (latestUser < 0) return;
    // Some OpenAI-compatible providers ignore a named tool choice. Keep the
    // instruction next to the question, only in the first provider request.
    if (stepNumber === 0 && activeTools?.length === 1 &&
      (turn?.recording ? activeTools[0] === recordingToolName : !turn && isActivityTool(activeTools[0]))) {
      const tool = activeTools[0];
      return { prompt: prompt.map((message, index) => index === latestUser && message.role === 'user'
        ? { ...message, content: [...message.content, {
          type: 'text' as const, text: '\n先调用 ' + tool + ' 获取真实数据。此步只发工具调用，收到结果后再回答。' +
            (tool === 'analyzeAssetActivity' ? '单日条件的 code 写成 d => 布尔表达式，仅保留用户明确要求的条件。' : ''),
        }] }
        : message) };
    }
    if (!turn || turn.recording) return;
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
