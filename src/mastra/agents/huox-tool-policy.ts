import { z } from 'zod';
import type { Processor, ProcessInputStepArgs } from '@mastra/core/processors';
import type { ToolHooks } from '@mastra/core/tools';
import { materialToolName, ragToolName } from '../chat-asset-sources.ts';
import { chatMaterialTurn } from '../chat-attachment-turn.ts';
import { ragQueryInputSchema } from '../../server/rag-client.js';
import { taskInputRequest } from '../tools/request-task-input.ts';
import { conversationTurns, historyBudget, huoxHistory } from '../memory/huox-history.ts';
import { agentModel } from '../model-config.ts';
import { activityToolsForStep, isActivityTool } from '../tools/asset-activity.js';
import { recordingToolName } from '../tools/recording-status.js';
import { continuedMaterialLabels, delegationTools, isShortContinuation, isSpecialistTool, recentDelegationTurn, selectedSpecialist,
  specialistLabel, userMessageText } from './huox-routing.ts';

const taskInputResult = z.object({ type: z.literal('json'), value: taskInputRequest });
const emptyRagOutput = z.object({ type: z.literal('json'), value: z.object({ results: z.tuple([]) }) });
const searchFinished = '本轮素材检索已结束，请勿再次调用 huahuoRagQueryTool。直接根据已有证据回答，证据不足就说明。用户另有明确要求时，可以继续完成其他任务。';

function isEmptySearchStep(step: ProcessInputStepArgs['steps'][number]) {
  const searches = step.toolResults.filter(result => result.toolName === ragToolName);
  return searches.length > 0 && searches.every(result => emptyRagOutput.safeParse(result.output).success);
}

function planTools(args: ProcessInputStepArgs) {
  const { stepNumber, steps, messageList, tools, activeTools, providerOptions, systemMessages, requestContext, runId } = args;
  const turn = chatMaterialTurn.getStore();
  const user = messageList.get.input.db().filter(message => message.role === 'user').at(-1);
  const text = turn?.userText ?? (user ? userMessageText(user) : '');
  const selected = selectedSpecialist(text);

  const history = messageList.get.remembered.db();
  // Short conversations already contain the original messages. Only advertise
  // paging when the stored history can overflow the model history budget.
  if (args.state.offerHistory === undefined) {
    let size = 0;
    args.state.offerHistory = history.some(message => {
      size += JSON.stringify(message).length;
      return size > historyBudget;
    });
  }
  const previousMessages = conversationTurns(history).at(-1) ?? [];
  const inputRequest = previousMessages.filter(message => message.role === 'assistant')
    .flatMap(message => message.content.parts).find(part => part.type === 'tool-invocation'
      && part.toolInvocation.toolName === 'requestTaskInput' && part.toolInvocation.state === 'result');
  const binding = inputRequest?.type === 'tool-invocation' && taskInputRequest.safeParse(inputRequest.toolInvocation.result);
  if (!selected && !turn && binding && binding.success && binding.data.externalResources === false)
    return { activeTools: [], toolChoice: 'none' as const, ...(agentModel.startsWith('deepseek/') && {
      providerOptions: { ...providerOptions, deepseek: { ...providerOptions?.deepseek, thinking: { type: 'enabled' } } },
    }) };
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

  // The current task can become private even if the material was ordinary
  // or absent. Re-evaluate after an automatic delegation, before its result is used.
  const awaitingReply = steps.some(step => step.toolResults.some(result => result.toolName === 'requestTaskInput'
    && taskInputResult.safeParse(result.output).success));
  const inquiryCalled = steps.some(step => step.toolCalls.some(call => call.toolName === 'agent-personal-inquiry'));
  // Some providers can emit the hidden input tool despite named tool choice.
  // Its error result is not an accepted request. Stop after one failed retry.
  const repeatedRequest = steps.filter(step => step.toolCalls.some(call => call.toolName === 'requestTaskInput')).length >= 2;
  if (inquiryCalled || awaitingReply || repeatedRequest) return { activeTools: [], toolChoice: 'none' as const };
  const privateInquiry = target === 'agent-personal-inquiry';
  const recording = turn?.recording;
  if (recording && stepNumber === 0) recording.runId = runId;
  if (recording?.used) return { activeTools: [], toolChoice: 'none' as const };
  // Private references are hidden from the parent. They do not determine the
  // permissions of an unrelated public question later in the same thread.
  const available = activeTools ?? Object.keys(tools ?? {});
  const activity = !target && !ambiguous && !continuing && !previous.includes('agent-personal-inquiry')
    ? activityToolsForStep(requestContext, runId, user, history) : [];
  const offerResults = !target && !ambiguous && !turn?.privateInquiry && !recording
    && (turn?.documents.some(document => document.contentAssetId) || /洞察|纲要|总结|摘要|模板|大纲|outline|insight/iu.test(text));
  const names = available.filter(name => {
    if (name === 'getAssetInsight' || name === 'getAssetSummary') return offerResults;
    if (name === 'requestTaskInput') return !target && !ambiguous && !turn?.privateInquiry && !recording;
    if (name === 'readConversationTurn') return !target && args.state.offerHistory === true && !turn?.privateInquiry;
    if (name === recordingToolName) return !!recording && !target;
    if (isActivityTool(name)) return activity.some(allowed => allowed === name);
    if (name === materialToolName) return !!turn?.documents.length && !turn.privateInquiry;
    if (isSpecialistTool(name)) return !ambiguous && (!target || (!attempted && name === target));
    if (name === 'onlineSearch' || name === 'urlFetch') return !privateInquiry && (!turn || turn.inherited);
    return !turn || (turn.inherited && name === ragToolName);
  });
  const forced = target && !attempted ? target : undefined;
  const toolChoice = forced && names.includes(forced)
    ? { type: 'tool' as const, toolName: forced } : ambiguous ? 'none' as const
      : turn || target || activity.length ? 'auto' as const : undefined;
  const usedActivity = steps.some(step => step.toolCalls.some(call => isActivityTool(call.toolName)));
  let hint: string | undefined;
  if (target && previous.length === 1 && previous[0] === target && !attempted) {
    hint = '同一专项保留了已交付的原文。委派只传本次修改要求、版本和新增资料，省略其已有的整篇稿件。';
  } else if (activity.length > 0) {
    hint = '仅当用户要查询本人资产统计时，先调用一次统计工具，按指定天数传 days，依据实际结果回答并注明时区。'
      + (activity.length === 2 ? '逐日筛选用 analyzeAssetActivity，按来源用 d.bySource，按类型用 d.byKind。'
        : '当前只提供周期总览。');
  } else if (!usedActivity && !selected && previous.length > 0) {
    hint = '上一轮实际委派：' + previous.map(specialistLabel).join('、') + '。'
      + (ambiguous ? '本轮短指令可能指向不同任务，请用户指明需要续做哪一个。'
        : previous.includes('agent-personal-inquiry')
          ? '该私有任务的内容仅原承办者可见。若本轮是回答其提问、补充经历、回顾或修改，须把本轮用户原话委派给同一承办者。只有用户独立发起新任务才直接转办。'
          : '原承办者保有自己的历史。需要回顾、摘录或继续其交付时，直接委派原承办者按用户要求取回原文或续做。新任务按当前要求处理。');
  }
  return {
    activeTools: names,
    tools: delegationTools(tools, names),
    ...(hint && { systemMessages: [...systemMessages, { role: 'system' as const, content: hint }] }),
    ...(toolChoice !== undefined && { toolChoice }),
    // DeepSeek named tool choice requires disabled thinking throughout that turn.
    ...(target
      && agentModel.startsWith('deepseek/') && {
      providerOptions: { ...providerOptions, deepseek: { ...providerOptions?.deepseek, thinking: { type: 'disabled' } } },
    }),
  };
}

export const huoxToolScope = {
  id: 'huox-tool-scope', processInputStep: planTools,
  processLLMRequest({ prompt }) { return { prompt: huoxHistory(prompt) }; },
} satisfies Processor;

// Keep the definition available for late model calls. Mastra rejects unknown names
// before hooks can intercept them. The hook below closes only the actual RAG read.
export function createHuoxSearchPolicy() {
  let closed = false;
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
