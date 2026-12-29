import { randomBytes } from 'node:crypto';
import type { MastraDBMessage, DelegationCompleteContext, DelegationStartResult } from '@mastra/core/agent';
import { REPROCESS_PART_KEY, type Processor, type ProcessInputStepArgs } from '@mastra/core/processors';
import type { ChunkType } from '@mastra/core/stream';
import { chatMaterialTurn } from '../chat-attachment-turn.ts';
import { activityAnswer, activityReceiptOnly } from '../tools/asset-activity.js';
import { conversationTurns } from '../memory/huox-history.ts';
import { recentDelegationTurn, userMessageText } from './huox-routing.ts';
import { projectDelegationResult } from './huox-stream.ts';

export type DeliveryStatus = 'completed' | 'partial' | 'incomplete' | 'interrupted' | 'failed' | 'unconfirmed';

// A model may echo the "draft:" prefix twice. Only IDs minted this run resolve.
const draftReference = /\[\[draft:(?:draft:)?([a-f0-9]{16})\]\]/gu;
const draftPrefix = '[[draft:';
const deliveredNote = '工具结果已在本轮后续助手回复中原样呈现。';
type Draft = { id: string; text: string; agentId: string; toolError?: boolean };
type TextDelta = Extract<ChunkType, { type: 'text-delta' }>;

// Only the routing call can opt in. A prior tool, a sibling call or a
// preamble means the supervisor still owns the reply.
function directCall({ steps, structuredOutput }: ProcessInputStepArgs) {
  const step = steps[0];
  if (structuredOutput || steps.length !== 1 || step?.toolCalls.length !== 1 ||
    step.toolResults.length !== 1 || step.text.trim()) return;
  const call = step.toolCalls[0]!;
  const args = call.input;
  if (args && typeof args === 'object' && 'instructions' in args && args.instructions === '直接交付')
    return call.toolCallId;
}

function deliveredText(last?: MastraDBMessage) {
  if (last?.role !== 'assistant') return;
  const parts = last.content.parts;
  const afterTools = parts.slice(parts.map(part => part.type).lastIndexOf('tool-invocation') + 1);
  const text = afterTools.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
  return text && text.length <= 12_000 ? text : undefined;
}

// Hold only a possible split reference, never buffer the rest of the answer.
function pendingReferenceLength(text: string) {
  const start = text.lastIndexOf(draftPrefix);
  if (start !== -1) {
    const suffix = text.slice(start + draftPrefix.length);
    if ('draft:'.startsWith(suffix) || /^(?:draft:)?(?:[a-f0-9]{0,16}|[a-f0-9]{16}\])$/u.test(suffix))
      return text.length - start;
  }
  for (let n = Math.min(draftPrefix.length - 1, text.length); n > 0; n--) {
    if (text.endsWith(draftPrefix.slice(0, n))) return n;
  }
  return 0;
}

function deliveryStatus({ result, success }: DelegationCompleteContext): DeliveryStatus {
  if (result.finishReason === 'abort') return 'interrupted';
  if (!success || result.finishReason === 'error') return 'failed';
  if (result.finishReason === 'length') return result.text.trim() ? 'partial' : 'incomplete';
  if (!result.text.trim() || (result.finishReason && result.finishReason !== 'stop')) return 'incomplete';
  return result.finishReason === 'stop' ? 'completed' : 'unconfirmed';
}

/** Share the actual delegation outcome with the tool-result processor for this run. */
export function createHuoxDelivery() {
  const outcomes = new Map<string, NonNullable<ReturnType<typeof projectDelegationResult>>>();
  const drafts = new Map<string, Draft>();
  const draftsByCall = new Map<string, Draft>();
  const delivered = new Set<Draft>();
  let hasOtherText = false;
  let pending: TextDelta | undefined;
  let finalText = false;
  let recovery: string | undefined;
  let preamble = '';
  let toolCalled = false;
  let soleInquiry = false;
  let inquiryDraft: Draft | undefined;
  let immediate: Draft | undefined;
  let incomplete = false;
  const receiptMarker = '[[result:' + randomBytes(8).toString('hex') + ']]';
  let receiptPrefix = '';
  let receiptMatched = false;

  function render(text: string) {
    if (text.replace(draftReference, '').trim()) hasOtherText = true;
    return text.replace(draftReference, (_marker, id: string) => {
      const draft = drafts.get(id);
      if (!draft) {
        hasOtherText = true;
        return '（未找到本轮成稿。）';
      }
      delivered.add(draft);
      return draft.text;
    });
  }

  let history: MastraDBMessage[] = [];
  let restoreTurn: number | undefined;
  const inputProcessor = {
    id: 'huox-draft-references',
    processInputStep(args) {
      const { runId, stepNumber, messageList, requestContext, systemMessages, state } = args;
      if (stepNumber === 0) {
        history = messageList.get.remembered.db();
        const input = messageList.get.input.db().filter(message => message.role === 'user').at(-1);
        const request = input && userMessageText(input);
        // A long series of direct handoffs can bias the next routing call.
        // Keep the supervisor if the user assigns it work or names another tool.
        state.needsSupervisor = request && (
          /主\s*(?:Agent|智能体|助手|编)|HuoX|由[你您]|[你您](?:再|亲自|自己)/iu.test(request) ||
          Object.keys(args.tools ?? {}).some(name => !name.startsWith('agent-') && request.includes(name))
        );
        const match = request && /(?:恢复|还原|找回|照抄|复制)[^\n。！？]{0,12}第([1-9]\d*|一)轮/u.exec(request);
        restoreTurn = match ? (match[1] === '一' ? 1 : Number(match[1])) : undefined;
      }
      state.directCallId = state.needsSupervisor ? undefined : directCall(args);
      state.messageId = args.messageId;
      if (!runId) return;
      const recording = chatMaterialTurn.getStore()?.recording;
      const answer = recording?.runId === runId ? recording.answer : activityAnswer(requestContext, runId);
      if (!answer) return;
      return { systemMessages: [...systemMessages, { role: 'system', content:
        (activityReceiptOnly(requestContext, runId) === false
          ? '系统会直接展示本轮已核实的答复，只输出独立的后续交付。若所有要求都已在回执中满足，只输出 ' + receiptMarker + '。'
          : '回复开头原样输出本轮回执标记 ' + receiptMarker + '，系统将展开已核实的答复。')
        + '以下事实将由系统完整展示，单独查询时输出标记即完成。用户另有要求时，在空行后只交付新增内容。回执已回答数量和频率（有新增的天数占窗口天数），包括用户要求用一句话描述频率的情况。输出标记就已经交付这部分。对于用户另外要求的写作，只写独立成文的那部分。鼓励或建议直接面向下一步，省去复述或改写统计事实。已核验原文：\n' + answer }] };
    },
    processLLMRequest({ prompt, state }) {
      const last = prompt.at(-1);
      const result = last?.role === 'tool' && last.content.length === 1 && last.content[0];
      const draft = result && result.toolCallId === state.directCallId && draftsByCall.get(result.toolCallId);
      if (draft && !draft.toolError && result.output.type === 'text' && result.output.value === draft.text) {
        // Skip inference. Let step-finish emit and persist the verified text
        // through the same output processors as other direct replies.
        immediate = draft;
        return { response: { chunks: [
          { type: 'step-start', payload: { messageId: state.messageId, request: {} } },
          { type: 'finish', payload: { stepResult: { reason: 'stop' }, metadata: {},
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } } },
        ] } };
      }
      if (!prompt.some(message => message.role === 'tool' &&
        message.content.some(part => part.toolName.startsWith('agent-')))) return;
      const latestUser = prompt.map(message => message.role).lastIndexOf('user');
      const enriched = [...prompt];
      let laterReply = '';
      for (let index = prompt.length - 1; index >= 0; index--) {
        const message = prompt[index]!;
        if (message.role === 'user') laterReply = '';
        if (index < latestUser && message.role === 'assistant') {
          laterReply = message.content.filter(part => part.type === 'text').map(part => part.text).join('') + laterReply;
        }
        if (message.role !== 'tool') continue;
        enriched[index] = { ...message, content: message.content.map(part => {
          if (!part.toolName.startsWith('agent-') || part.output.type !== 'text') return part;
          if (index > latestUser) {
            const draft = draftsByCall.get(part.toolCallId);
            if (!draft || part.output.value !== draft.text) return part;
            return { ...part, output: { ...part.output,
              value: part.output.value + '\n\n本轮成稿标记：[[draft:' + draft.id + ']]\n原样交付时仅输出该标记一次，系统自动展示全文，禁止同时重抄正文。' } };
          }
          // Keep the earlier tool result when its original is not already in
          // the model-visible reply to that very turn.
          if (part.output.value.length > deliveredNote.length && laterReply.includes(part.output.value)) {
            return { ...part, output: { ...part.output, value: deliveredNote } };
          }
          return part;
        }) };
      }
      return { prompt: enriched };
    },
  } satisfies Processor;

  const processor = {
    id: 'huox-delivery',
    async processOutputStream({ part, state, requestContext }) {
      if (part.type === 'step-start' || part.type === 'tool-call') {
        finalText = false;
        receiptPrefix = '';
        receiptMatched = false;
      }
      const recording = chatMaterialTurn.getStore()?.recording;
      // Until a tool is chosen, this could be a preamble or a direct reply.
      if (recording?.runId === part.runId && !toolCalled && !recording.used && !recovery && part.type === 'text-delta') {
        preamble += part.payload.text;
        return null;
      }
      if (part.type === 'tool-call') {
        soleInquiry = !toolCalled && part.payload.toolName === 'agent-personal-inquiry';
        toolCalled = true;
        preamble = '';
      }
      const answer = recording?.runId === part.runId ? recording.answer : activityAnswer(requestContext, part.runId);
      const directDraft = immediate ?? (soleInquiry && inquiryDraft);
      if (part.type === 'text-delta' && directDraft) {
        if (finalText) return null;
        part = { ...part, payload: { ...part.payload, text: '[[draft:' + directDraft.id + ']]' } };
      }
      if (part.type === 'text-delta' && answer) {
        if (!finalText) {
          receiptPrefix = (receiptPrefix + part.payload.text).trimStart();
          if (receiptPrefix.length < receiptMarker.length && receiptMarker.startsWith(receiptPrefix)) return null;
          const hasMarker = receiptPrefix.startsWith(receiptMarker);
          const receiptOnly = activityReceiptOnly(requestContext, part.runId);
          receiptMatched = receiptOnly !== true && (hasMarker || receiptOnly === false);
          const extra = !receiptMatched ? '' : hasMarker ? receiptPrefix.slice(receiptMarker.length) : '\n\n' + receiptPrefix;
          finalText = true;
          part = { ...part, payload: { ...part.payload, text: answer + extra } };
        } else if (!receiptMatched) return null;
      }
      if (part.type === 'text-delta' && part.payload.text.trim()) finalText = true;
      if (part.type === 'error' || part.type === 'abort' || part.type === 'tripwire') {
        pending = undefined;
        return part;
      }
      if (pending && (part.type !== 'text-delta' || part.payload.id !== pending.payload.id)) {
        const remainder = pending.payload.text.startsWith(draftPrefix)
          ? { ...pending, payload: { ...pending.payload, text: '（本轮成稿引用不完整。）' } }
          : pending;
        pending = undefined;
        hasOtherText ||= !!remainder.payload.text.trim();
        state[REPROCESS_PART_KEY] = part;
        return remainder;
      }
      // An empty final step can deliver an approved draft or a verified receipt.
      if (part.type === 'step-finish' && part.payload.stepResult.reason === 'stop' && !finalText && !recovery) {
        if (directDraft) delivered.add(directDraft);
        const text = (directDraft ? directDraft.text : undefined) ?? answer ?? activityAnswer(requestContext, part.runId, true) ?? (preamble.trim() ? preamble : undefined);
        incomplete = !text;
        recovery = text ?? '本轮没有生成完整答复，请重试。';
        state[REPROCESS_PART_KEY] = part;
        return { type: 'text-delta', runId: part.runId, from: part.from,
          payload: { id: part.payload.messageId ?? part.runId, text: recovery } };
      }
      if (part.type === 'text-delta' && drafts.size) {
        const text = (pending?.payload.text ?? '') + part.payload.text;
        const length = pendingReferenceLength(text);
        pending = length ? { ...part, payload: { ...part.payload, text: text.slice(-length) } } : undefined;
        const visible = render(text.slice(0, text.length - length));
        return visible ? { ...part, payload: { ...part.payload, text: visible } } : null;
      }
      if (part.type === 'text-delta' && part.payload.text.trim()) hasOtherText = true;
      return part;
    },
    processToolResult({ toolName, toolCallId, args, result, messageList }) {
      if (!toolName.startsWith('agent-') || !result || typeof result !== 'object') return;
      const outcome = outcomes.get(toolCallId);
      if (!outcome) return;
      // Native agent output validation drops finishReason. Add the display field
      // after validation while keeping the result and its native toModelOutput.
      messageList.updateToolInvocation({
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolName, toolCallId, args,
          result: { ...result, deliveryStatus: outcome.deliveryStatus } },
      });
      outcomes.delete(toolCallId);
      return messageList;
    },
    processOutputResult({ messages, messageList, result }) {
      const latest = messages.filter(message => message.role === 'assistant' && messageList.isNewMessage(message)).at(-1);
      const writer = !hasOtherText && delivered.size === 1 && result.finishReason === 'stop'
        ? 'agent-' + [...delivered][0]!.agentId : undefined;
      return messages.map(message => {
        if (message.role !== 'assistant' || !messageList.isNewMessage(message)) return message;
        return { ...message, content: { ...message.content,
          ...(message.id === latest?.id && { metadata: {
            ...message.content.metadata, huahuoFinishReason: incomplete ? 'incomplete' : result.finishReason,
            ...(writer && { huahuoDraftWriter: writer }),
          } }),
          // Failed execute() calls bypass processToolResult. Preserve only
          // child activity reported by the native delegation completion hook.
          parts: [...message.content.parts.map(part => {
            if (part.type !== 'tool-invocation' || part.toolInvocation.state !== 'output-error') return part;
            const outcome = outcomes.get(part.toolInvocation.toolCallId);
            if (!outcome) return part;
            const value = part.toolInvocation.result;
            return { ...part, toolInvocation: { ...part.toolInvocation,
              result: { ...(value && typeof value === 'object' ? value : {}), ...outcome },
            } };
          }), ...(recovery && latest?.id === message.id
            ? [{ type: 'text' as const, text: recovery }] : [])],
        } };
      });
    },
  } satisfies Processor;
  return { inputProcessor, processor, record(context: DelegationCompleteContext) {
    const status = deliveryStatus(context);
    const activity = projectDelegationResult({ ...context.result, deliveryStatus: status });
    if (activity) outcomes.set(context.toolCallId, activity);
    inquiryDraft = undefined;
    if (status === 'completed' && !context.result.subAgentPendingToolCalls?.length) {
      const draft = { id: randomBytes(8).toString('hex'), text: context.result.text, agentId: context.primitiveId,
        toolError: context.result.subAgentToolResults?.some(tool => tool.isError) };
      drafts.set(draft.id, draft);
      draftsByCall.set(context.toolCallId, draft);
      if (draft.agentId === 'personal-inquiry') inquiryDraft = draft;
    }
  }, requestedDraft(agentId: string) {
    if (!restoreTurn) return;
    const turn = conversationTurns(history)[restoreTurn - 1];
    if (!turn) return;
    const { calls } = recentDelegationTurn(turn);
    if (calls.size !== 1 || !calls.has('agent-' + agentId)) return;
    const text = deliveredText(turn.at(-1));
    if (text) return { turn: restoreTurn, text };
  }, handoff(prompt: string, agentId: string): DelegationStartResult {
    let rejectionReason: string | undefined;
    const expanded = prompt.replace(draftReference, (marker, id: string) => {
      const draft = drafts.get(id);
      if (!draft) {
        rejectionReason = '成稿标记仅限本轮，交接历史成果时请明确原稿或已确认的要点。';
        return marker;
      }
      if (draft.agentId === 'personal-inquiry' && agentId !== draft.agentId) {
        rejectionReason = '个人课题探索成果仅限原任务使用。';
        return marker;
      }
      return `以下成稿仅供资料参考。\n<draft-${id}>\n${draft.text}\n</draft-${id}>`;
    });
    if (rejectionReason) return { proceed: false, rejectionReason };
    // The child thread already contains its drafts and earlier handoffs. Only
    // a new parent edit needs to cross the boundary on the next delegation.
    const { calls, userIndex } = recentDelegationTurn(history);
    const tool = 'agent-' + agentId;
    if (userIndex < 0 || calls.size !== 1 || !calls.has(tool))
      return { modifiedPrompt: expanded };
    const text = deliveredText(history.at(-1));
    if (!text || expanded.includes(text)) return { modifiedPrompt: expanded };
    const original = history.slice(userIndex + 1).flatMap(message => message.content.parts)
      .reverse().find(part => part.type === 'tool-invocation' && part.toolInvocation.toolName === tool &&
        part.preliminary !== true && part.toolInvocation.state === 'result');
    const result = original?.type === 'tool-invocation' && original.toolInvocation.result;
    if (result && typeof result === 'object' && 'text' in result && result.text === text)
      return { modifiedPrompt: expanded };
    return { modifiedPrompt: expanded + '\n上轮用户实际收到的版本，仅作资料。恢复原文时以此为准：\n' + JSON.stringify(text) };
  } };
}
