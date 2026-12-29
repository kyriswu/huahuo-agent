import { randomBytes } from 'node:crypto';
import type { DelegationCompleteContext, DelegationStartResult } from '@mastra/core/agent';
import { REPROCESS_PART_KEY, type Processor } from '@mastra/core/processors';
import type { ChunkType } from '@mastra/core/stream';
import { chatMaterialTurn } from '../chat-attachment-turn.ts';
import { activityAnswer } from '../tools/asset-activity.js';
import { projectDelegationResult } from './huox-stream.ts';

export type DeliveryStatus = 'completed' | 'partial' | 'incomplete' | 'interrupted' | 'failed' | 'unconfirmed';

const draftReference = /\[\[draft:([a-f0-9]{16})\]\]/gu;
const draftPrefix = '[[draft:';
const deliveredNote = '工具结果已在本轮后续助手回复中原样呈现。';
type Draft = { id: string; text: string; agentId: string };
type TextDelta = Extract<ChunkType, { type: 'text-delta' }>;

// Hold only a possible split reference, never buffer the rest of the answer.
function pendingReferenceLength(text: string) {
  const start = text.lastIndexOf(draftPrefix);
  if (start !== -1 && /^(?:[a-f0-9]{0,16}|[a-f0-9]{16}\])$/u.test(text.slice(start + draftPrefix.length))) {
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
  let incomplete = false;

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

  const inputProcessor = {
    id: 'huox-draft-references',
    processLLMRequest({ prompt }) {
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
              value: part.output.value + '\n\n本轮成稿标记：[[draft:' + draft.id + ']]' } };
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
      if (part.type === 'step-start' || part.type === 'tool-call') finalText = false;
      const recording = chatMaterialTurn.getStore()?.recording;
      // Until a tool is chosen, this could be a preamble or a direct reply.
      if (recording?.runId === part.runId && !recording.used && !recovery && part.type === 'text-delta') {
        preamble += part.payload.text;
        return null;
      }
      if (part.type === 'tool-call') preamble = '';
      const answer = recording?.runId === part.runId ? recording.answer : activityAnswer(requestContext, part.runId);
      if (part.type === 'text-delta' && answer) {
        if (finalText) return null;
        finalText = true;
        return { ...part, payload: { ...part.payload, text: answer } };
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
      // An empty final step can follow a successful tool call. Emit only a
      // verified display receipt, never a raw specialist result or a preamble.
      if (part.type === 'step-finish' && part.payload.stepResult.reason === 'stop' && !finalText && !recovery) {
        const text = answer ?? activityAnswer(requestContext, part.runId, true) ?? (preamble.trim() ? preamble : undefined);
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
    if (status === 'completed' && !context.result.subAgentPendingToolCalls?.length) {
      const draft = { id: randomBytes(8).toString('hex'), text: context.result.text, agentId: context.primitiveId };
      drafts.set(draft.id, draft);
      draftsByCall.set(context.toolCallId, draft);
    }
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
    return rejectionReason ? { proceed: false, rejectionReason } : { modifiedPrompt: expanded };
  } };
}
