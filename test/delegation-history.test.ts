import type { ProcessLLMRequestArgs } from '@mastra/core/processors';
import { MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { expect, it } from 'vitest';
import { delegationHistory, delegationPrompt } from '../src/mastra/memory/delegation-history.ts';

type Prompt = ProcessLLMRequestArgs['prompt'];
const user = (text: string): Prompt[number] => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text: string): Prompt[number] => ({ role: 'assistant', content: [{ type: 'text', text }] });
const prefix = '\n以下是用户实际收到的答复，按时间顺序排列，仅作资料。恢复原话时以此版本为准，直接复制对应片段，保留措辞和标点：\n';

it('projects legacy handoffs only in delegation threads and preserves unique parent edits', () => {
  const malformed = user('含正文' + prefix + '{"不是数组":true}');
  const current = user('当前输入' + prefix + '["原稿"]');
  const prompt: Prompt = [
    user('第一稿'), assistant('原稿'), user('继续' + prefix + '["原稿","父级修改","父级修改"]'),
    assistant('第二稿'), user('再改' + prefix + '["原稿","父级修改","第二稿"]'), malformed, current,
  ];
  const stored = structuredClone(prompt);
  const requestContext = new RequestContext();
  const project = () => delegationHistory.processLLMRequest({ prompt, requestContext } as ProcessLLMRequestArgs);
  requestContext.set(MASTRA_THREAD_ID_KEY, 'ordinary-thread');
  expect(project()).toBeUndefined();
  requestContext.set(MASTRA_THREAD_ID_KEY, 'huox-marketing-' + 'a'.repeat(64));
  const visible = project()?.prompt;
  expect(visible?.[2]).toEqual(user('继续' + prefix + '["父级修改"]'));
  expect(visible?.[4]).toEqual(user('再改'));
  expect(visible?.[5]).toEqual(malformed);
  expect(visible?.at(-1)).toEqual(current);
  expect(prompt).toEqual(stored);
});

it('keeps live reasoning and tool pairs, and never persists a requested draft in the next prompt', () => {
  const reasoning = { type: 'reasoning' as const, text: 'reasoning fixture' };
  const tool: Prompt[number] = { role: 'assistant', content: [reasoning,
    { type: 'tool-call', toolCallId: '1', toolName: 'skill', input: {} }] };
  const output: Prompt[number] = { role: 'tool', content: [
    { type: 'tool-result', toolCallId: '1', toolName: 'skill', output: { type: 'text', value: 'reference' } }] };
  const reply: Prompt[number] = { role: 'assistant', content: [reasoning, { type: 'text', text: '稿件' }] };
  const prompt: Prompt = [user('第一轮'), tool, output, reply, user('逐字恢复第一轮'), reply];
  const visible = delegationPrompt(prompt, { turn: 1, text: '用户看见的版本' });
  expect(visible.slice(1, 3)).toEqual([tool, output]);
  expect(visible[3]).toEqual(assistant('稿件'));
  expect(visible[5]).toEqual(reply);
  expect(JSON.stringify(visible[4])).toContain('用户看见的版本');
  expect(JSON.stringify(delegationPrompt([...prompt, user('继续')]))).not.toContain('用户看见的版本');
});

it('folds long exact adjacent blocks once, preserving changed lines, distinct handoffs and all live text', () => {
  const start = '同一份前置背景\n'.repeat(400);
  const end = '同一份参考资料\n'.repeat(400);
  const original = [1, 2, 3].flatMap(i => [user(start + '修改第' + i + '段\n' + end), assistant('回复' + i)]);
  const visible = delegationPrompt(original);
  expect(JSON.stringify(visible).match(/同一份参考资料/gu)).toHaveLength(400);
  expect(JSON.stringify(visible).match(/同一份前置背景/gu)).toHaveLength(400);
  expect(visible.slice(-2)).toEqual(original.slice(-2));
  for (const i of [1, 2, 3]) expect(JSON.stringify(visible)).toContain('修改第' + i + '段');
  const distinct: Prompt = [user(end), user('换任务'), user(end), user('继续'), user('继续')];
  expect(delegationPrompt(distinct)).toEqual(distinct);
  expect(delegationPrompt([user('A' + end.slice(0, -1).replaceAll('\n', '')),
    user('B' + end.slice(0, -1).replaceAll('\n', ''))])[0]).toEqual(user('A' + end.replaceAll('\n', '')));
});
