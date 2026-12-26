import { z } from 'zod';
import type { Processor, ProcessInputStepArgs } from '@mastra/core/processors';
import type { ToolHooks } from '@mastra/core/tools';
import { materialToolName, ragToolName } from '../chat-asset-sources.ts';
import { chatMaterialTurn } from '../chat-attachment-turn.ts';
import { ragQueryInputSchema } from '../../server/rag-client.js';
import { agentModel } from '../model-config.ts';
import { activityToolsForStep, asksSourceDates, completedActivity, isActivityTool, isSourceFilter,
  requireActivity } from '../tools/asset-activity.js';
import { recordingToolName } from '../tools/recording-status.js';
import { materialToolStep } from './huox-asset-scope.ts';
import { continuedMaterialLabels, isShortContinuation, isSpecialistTool, recentDelegationTurn, selectedSpecialist,
  specialistLabel, userMessageText } from './huox-routing.ts';

const emptyRagOutput = z.object({ type: z.literal('json'), value: z.object({ results: z.tuple([]) }) });
const searchFinished = '本轮素材检索已结束，请勿再次调用 huahuoRagQueryTool。直接根据已有证据回答，证据不足就说明。用户另有明确要求时，可以继续完成其他任务。';

function isEmptySearchStep(step: ProcessInputStepArgs['steps'][number]) {
  const searches = step.toolResults.filter(result => result.toolName === ragToolName);
  return searches.length > 0 && searches.every(result => emptyRagOutput.safeParse(result.output).success);
}

function thinkingOptions(providerOptions: ProcessInputStepArgs['providerOptions']) {
  if (!agentModel.startsWith('deepseek/')) return {};
  return { providerOptions: { ...providerOptions, deepseek: { ...providerOptions?.deepseek, thinking: { type: 'disabled' } } } };
}

function planTools(args: ProcessInputStepArgs) {
  const { stepNumber, steps, messageList, tools, activeTools, providerOptions, systemMessages, requestContext, runId } = args;
  const turn = chatMaterialTurn.getStore();
  const user = messageList.get.input.db().filter(message => message.role === 'user').at(-1);
  const text = turn?.userText ?? (user ? userMessageText(user) : '');
  const selected = selectedSpecialist(text);
  const material = materialToolStep(args, turn, user, text, selected);
  if (material) return material;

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
  const completed = requestContext && runId ? completedActivity(requestContext, runId) : undefined;
  if (completed && available.includes(completed)) {
    return {
      activeTools: [completed],
      toolChoice: 'none' as const,
      systemMessages: [...systemMessages, { role: 'system' as const,
        content: '本轮统计已执行，请根据第一次统计结果作答，不要再次调用统计工具。' }],
      ...thinkingOptions(providerOptions),
    };
  }
  const usedActivity = steps.some(step => step.toolCalls.some(call => isActivityTool(call.toolName)));
  const activity = !turn && !target && !ambiguous && !continuing && !previous.includes('agent-personal-inquiry')
    ? activityToolsForStep(requestContext, runId, user, history) : [];
  const names = available.filter(name => {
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
  let hint: string | undefined;
  if (activity.length > 0) {
    hint = (activityTarget
      ? '本步先调用 ' + activityTarget + '。按用户指定的天数传入 days，日期和时区由服务端确定。' +
        (activityTarget === 'analyzeAssetActivity' ? activityHint : '')
      : activityHint) +
      '必须先查再答。只引用本次工具结果和实际统计范围。录音卡看来源，全部音频看类型。只回答用户关心的指标，注明时区。';
  } else if (!usedActivity && !selected && previous.length > 0) {
    hint = '上一轮实际委派：' + previous.map(specialistLabel).join('、') + '。'
      + (ambiguous ? '本轮短指令可能指向不同任务，请用户指明需要续做哪一个。'
        : '续谈沿用原任务及子会话中的已交付结果，明确的其他任务重新分派。');
  }
  return {
    activeTools: activityTarget && names.includes(activityTarget) ? [activityTarget] : names,
    ...(hint && { systemMessages: [...systemMessages, { role: 'system' as const, content: hint }] }),
    ...(toolChoice !== undefined && { toolChoice }),
    // DeepSeek named tool choice requires disabled thinking throughout that turn.
    ...((target || activityTarget || usedActivity) && thinkingOptions(providerOptions)),
  };
}

export const huoxToolScope = { id: 'huox-tool-scope', processInputStep: planTools } satisfies Processor;

// Keep the definition available for late model calls. Mastra rejects unknown names
// before hooks can intercept them. The hook below closes only the actual RAG read.
export function createHuoxToolPolicy() {
  let closed = false;
  let activityCalled = false;
  const processor = {
    id: 'huox-search-stop',
    processInputStep({ steps, activeTools, systemMessages }) {
      if (!activeTools?.includes(ragToolName)) return;
      if (!closed) closed = steps.some((step, i) => i > 0 && isEmptySearchStep(step) && isEmptySearchStep(steps[i - 1]));
      if (!closed) return;
      return {
        ...(activeTools.length === 1 ? { toolChoice: 'none' as const } : {}),
        systemMessages: [...systemMessages, { role: 'system' as const, content: searchFinished }],
      };
    },
  } satisfies Processor;
  const hooks = {
    beforeToolCall({ toolName, input }) {
      // Parallel calls can arrive before the first read has completed.
      if (isActivityTool(toolName)) {
        if (activityCalled) return { proceed: false, output: { status: 'skipped' } };
        activityCalled = true;
      }
      if (!closed || toolName !== ragToolName) return;
      const parsed = ragQueryInputSchema.safeParse(input);
      return { proceed: false, output: {
        status: 'skipped', message: searchFinished, results: [],
        query: parsed.success ? parsed.data.query : '', mode: parsed.success ? parsed.data.mode : 'hybrid',
      } };
    },
  } satisfies ToolHooks;
  return { processor, hooks };
}
