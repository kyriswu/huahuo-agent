import type { DelegationStartContext, DelegationCompleteContext } from '@mastra/core/agent';
import type { Processor, ProcessorStreamWriter } from '@mastra/core/processors';
import type { ExecutionStatus as Status, TurnTiming as Turn, AgentCallTiming as AgentCall } from '../../contracts/chat-timing.js';

type Timing = Pick<Turn, 'startedAt' | 'finishedAt' | 'durationMs' | 'status'>;

function status(reason: string): Status {
  if (reason === 'stop') return 'completed';
  if (reason === 'length') return 'partial';
  if (reason === 'abort') return 'cancelled';
  if (['error', 'tripwire', 'content-filter', 'content_filter'].includes(reason)) return 'failed';
  if (reason === 'suspended' || reason === 'suspend') return 'suspended';
  return 'incomplete';
}
function running(at: number): Timing {
  return { startedAt: new Date(at).toISOString(), finishedAt: null, durationMs: null, status: 'running' };
}
function finish(value: Timing, at: number, state: Status) {
  // A pause is not a completed round; do not invent an end time.
  if (state === 'suspended') return { ...value, status: state };
  const end = Math.max(Date.parse(value.startedAt), at);
  return { ...value, finishedAt: new Date(end).toISOString(), durationMs: end - Date.parse(value.startedAt), status: state };
}

/** One instance per native invocation; no global clock state or telemetry dependency. */
export function createHuoxTiming() {
  let startedAt = Date.now();
  let inputMessageId: string | null = null;
  let turn: Turn | undefined;
  let writer: ProcessorStreamWriter | undefined;
  const calls = new Map<string, AgentCall>();
  const emit = async (type: 'data-huahuo-turn' | 'data-huahuo-agent-call', data: Turn | AgentCall) => {
    await writer?.custom({ type, data });
  };
  const processor = {
    id: 'huox-timing',
    processInput({ messageList, messages }) {
      startedAt = Date.now();
      const inputs = new Set(messageList.get.input.db().map(message => message.id));
      inputMessageId = messageList.get.input.db().filter(message => message.role === 'user').at(-1)?.id ?? null;
      // Incoming client metadata is never authoritative runtime data.
      return messages.map(message => {
        if (!inputs.has(message.id) || !message.content.metadata) return message;
        const { huahuoTurn: _turn, huahuoAgentCalls: _calls, ...metadata } = message.content.metadata;
        return { ...message, content: { ...message.content, metadata } };
      });
    },
    async processInputStep({ runId, writer: streamWriter }) {
      writer = streamWriter;
      if (!turn && runId) {
        turn = { runId, inputMessageId, ...running(startedAt) };
        await emit('data-huahuo-turn', turn);
      }
    },
    async processOutputResult({ messages, messageList, result, writer: streamWriter }) {
      writer = streamWriter ?? writer;
      if (!turn) return messageList;
      const last = messages.filter(message => message.role === 'assistant' && messageList.isNewMessage(message)).at(-1);
      const empty = result.finishReason === 'stop' && (!last || last.content.metadata?.huahuoFinishReason === 'incomplete');
      if (!turn.finishedAt) turn = { ...turn, ...finish(turn, Date.now(), empty ? 'incomplete' : status(result.finishReason)) };
      for (const [id, call] of calls) {
        if (call.status !== 'running') continue;
        // Missing completion evidence stays incomplete, never a successful duration.
        const pending = { ...call, status: 'incomplete' as const };
        calls.set(id, pending);
        await emit('data-huahuo-agent-call', pending);
      }
      await emit('data-huahuo-turn', turn);
      return messages.map(message => {
        if (message.role !== 'assistant' || !messageList.isNewMessage(message)) return message;
        const ownCalls = message.content.parts.flatMap(part => part.type === 'tool-invocation'
          ? [calls.get(part.toolInvocation.toolCallId)].filter((call): call is AgentCall => !!call) : []);
        return { ...message, content: { ...message.content, metadata: { ...message.content.metadata,
          huahuoTurn: turn, huahuoAgentCalls: ownCalls,
        } } };
      });
    },
  } satisfies Processor;
  return { processor,
    async start(context: DelegationStartContext) {
      const call: AgentCall = { runId: context.runId, toolCallId: context.toolCallId,
        agentId: context.primitiveId, ...running(Date.now()) };
      calls.set(context.toolCallId, call);
      await emit('data-huahuo-agent-call', call);
    },
    async complete(context: DelegationCompleteContext) {
      const call = calls.get(context.toolCallId);
      if (!call) return;
      const completed = { ...call, ...finish(call, Date.now(),
        context.result.finishReason === 'abort' ? 'cancelled' : !context.success ? 'failed'
          : context.result.finishReason === 'stop' && !context.result.text.trim() ? 'incomplete' : status(context.result.finishReason ?? '')) };
      calls.set(context.toolCallId, completed);
      await emit('data-huahuo-agent-call', completed);
    },
  };
}
