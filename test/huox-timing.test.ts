import { afterEach, expect, it, vi } from 'vitest';
import { MessageList, type DelegationCompleteContext, type DelegationStartContext } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import type { ProcessInputStepArgs, ProcessOutputResultArgs, ProcessInputArgs } from '@mastra/core/processors';
import { createHuoxTiming } from '../src/mastra/agents/huox-timing.js';

afterEach(() => vi.useRealTimers());
const base = Date.parse('2026-01-01T00:00:00.000Z');
function fixture() {
  const timing = createHuoxTiming();
  const messages = new MessageList({ threadId: 'thread', resourceId: 'owner' });
  messages.add({ id: 'question', role: 'user', content: 'hello', metadata: { huahuoTurn: { runId: 'forged' } } }, 'input');
  const events: Array<{type:string;data?:any}> = [];
  const args = {
    messageList: messages, messages: messages.get.all.db(), systemMessages: [], state: {}, retryCount: 0,
    abort: () => { throw new Error('abort'); },
    writer: { custom: async (event: {type:string}) => { events.push(structuredClone(event)); } },
  } satisfies ProcessInputArgs;
  const input = timing.processor.processInput(args);
  expect(input[0]?.content.metadata).not.toHaveProperty('huahuoTurn');
  const step: ProcessInputStepArgs = { ...args, runId: 'run', stepNumber: 0, steps: [], model: {} as ProcessInputStepArgs['model'] };
  const start = (toolCallId: string): DelegationStartContext => ({ runId: 'run', toolCallId, primitiveId: 'marketing',
    primitiveType: 'agent', prompt: 'private prompt', params: {}, iteration: 1, parentAgentId: 'huox', parentAgentName: 'HuoX',
    messages: [], requestContext: new RequestContext() });
  const complete = (toolCallId: string, reason = 'stop'): DelegationCompleteContext => ({ ...start(toolCallId),
    result: { text: 'private result', finishReason: reason as DelegationCompleteContext['result']['finishReason'] },
    duration: 999999, success: reason !== 'error', messages: [], bail() {} });
  const finish = async (reason: string) => {
    messages.add({ id: 'reply', role: 'assistant', createdAt: new Date(), content: { format: 2, parts: [
      { type: 'text', text: 'done' },
      ...['one', 'two'].map(toolCallId => ({ type: 'tool-invocation' as const,
        toolInvocation: { state: 'result' as const, toolName: 'agent-marketing', toolCallId, args: {}, result: {} } })),
    ] } }, 'response');
    const output: ProcessOutputResultArgs = { ...args, messages: messages.get.all.db(),
      result: { text: 'done', usage: {} as ProcessOutputResultArgs['result']['usage'], finishReason: reason, steps: [] } };
    const result = await timing.processor.processOutputResult(output);
    if (!Array.isArray(result)) throw new Error('missing timing');
    return result.find(message => message.id === 'reply')!.content.metadata!;
  };
  return { timing, step, start, complete, finish, events };
}

it('keeps repeated parallel calls separate, times the parent independently, and freezes the terminal receipt', async () => {
  vi.useFakeTimers(); vi.setSystemTime(base);
  const f = fixture();
  await f.timing.processor.processInputStep(f.step);
  await f.timing.start(f.start('one'));
  vi.setSystemTime(base + 10); await f.timing.start(f.start('two'));
  vi.setSystemTime(base + 80); await f.timing.complete(f.complete('two'));
  vi.setSystemTime(base + 90); await f.timing.complete(f.complete('one'));
  vi.setSystemTime(base + 100);
  const metadata = await f.finish('stop');
  expect(metadata.huahuoTurn).toMatchObject({ runId: 'run', durationMs: 100, status: 'completed' });
  expect(metadata.huahuoAgentCalls).toMatchObject([
    { toolCallId: 'one', agentId: 'marketing', durationMs: 90 },
    { toolCallId: 'two', agentId: 'marketing', durationMs: 70 },
  ]);
  vi.setSystemTime(base + 500);
  expect((await f.finish('stop')).huahuoTurn).toEqual(metadata.huahuoTurn);
  expect(JSON.stringify(f.events)).not.toContain('private');
});

it.each(['abort', 'error', 'length', 'suspend'])('records %s without guessing unfinished child durations', async reason => {
  vi.useFakeTimers(); vi.setSystemTime(base);
  const f = fixture();
  await f.timing.processor.processInputStep(f.step);
  await f.timing.start(f.start('one'));
  vi.setSystemTime(base + 100);
  const metadata = await f.finish(reason);
  const expected = { abort: 'cancelled', error: 'failed', length: 'partial', suspend: 'suspended' }[reason]!;
  expect(metadata.huahuoTurn).toMatchObject({ status: expected, durationMs: reason === 'suspend' ? null : 100 });
  expect(metadata.huahuoAgentCalls).toMatchObject([{ toolCallId: 'one', status: 'incomplete', durationMs: null, finishedAt: null }]);
});
