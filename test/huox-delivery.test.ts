import type { DelegationCompleteContext } from '@mastra/core/agent';
import type { ProcessInputStepArgs, ProcessLLMRequestArgs } from '@mastra/core/processors';
import { expect, it } from 'vitest';
import { createHuoxDelivery } from '../src/mastra/agents/huox-delivery.ts';

it('keeps the supervisor when a direct handoff has unfinished work or a different result', () => {
  const call = { toolName: 'agent-marketing', toolCallId: 'one', input: { instructions: '直接交付' } };
  const step = { toolCalls: [call], toolResults: [call], text: '' };
  const tool = { toolName: 'skill', toolCallId: 'read' };
  function attempt(result: Partial<DelegationCompleteContext['result']>, steps = [step], value = '成稿') {
    const { inputProcessor, record } = createHuoxDelivery();
    record({ primitiveId: 'marketing', toolCallId: call.toolCallId, success: true,
      result: { text: '成稿', finishReason: 'stop', ...result } } as DelegationCompleteContext);
    const state = {};
    inputProcessor.processInputStep({ stepNumber: steps.length, steps, state } as ProcessInputStepArgs);
    const prompt: ProcessLLMRequestArgs['prompt'] = [{ role: 'tool', content: [{
      type: 'tool-result', toolName: call.toolName, toolCallId: call.toolCallId, output: { type: 'text', value },
    }] }];
    return inputProcessor.processLLMRequest({ prompt, state } as ProcessLLMRequestArgs)?.response;
  }
  expect(attempt({})).toBeDefined();
  expect(attempt({ finishReason: undefined })).toBeUndefined();
  expect(attempt({ subAgentPendingToolCalls: [tool] })).toBeUndefined();
  expect(attempt({ subAgentToolResults: [{ ...tool, isError: true }] })).toBeUndefined();
  expect(attempt({}, [step, step])).toBeUndefined();
  expect(attempt({}, [{ ...step, text: '稍后还会补充。' }])).toBeUndefined();
  expect(attempt({}, [step], '替换后的回执')).toBeUndefined();
});
