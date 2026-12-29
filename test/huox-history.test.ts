import { describe, expect, it } from 'vitest';
import { huoxHistory, windowTurns } from '../src/mastra/memory/huox-history.ts';

describe('HuoX model history', () => {
  it('omits an obsolete handoff decision only for a single verbatim delivery, keeping stored and live calls intact', () => {
    const call = { toolName: 'agent-marketing', toolCallId: 'one' };
    const prompt: Parameters<typeof huoxHistory>[0] = [
      { role: 'user', content: [{ type: 'text', text: '改稿' }] },
      { role: 'assistant', content: [{ type: 'tool-call', ...call, input: { prompt: '任务', remainingTasks: [] } }] },
      { role: 'tool', content: [{ type: 'tool-result', ...call, output: { type: 'text', value: '原稿' } }] },
      { role: 'assistant', content: [{ type: 'text', text: '原稿' }] },
    ];
    const next = { role: 'user' as const, content: [{ type: 'text' as const, text: '再附选稿建议' }] };
    const original = structuredClone(prompt);
    expect(huoxHistory([...prompt, next])).toEqual([prompt[0], prompt[3], next]);
    expect(huoxHistory(prompt)).toEqual(original);
    expect(prompt).toEqual(original);
    const edited = [...prompt.slice(0, 3), { role: 'assistant' as const, content: [{ type: 'text' as const, text: '改后稿' }] }, next];
    expect(huoxHistory(edited)).toEqual(edited);
  });

  it('keeps contiguous whole recent turns, and the live turn even when the live input exceeds budget', () => {
    const message = (role: string, text: string) => ({ role, text });
    const opening = [message('system', 'rules'), message('user', 'brief'), message('assistant', 'ok')];
    const old = [message('user', 'outdated'), message('assistant', 'x'.repeat(800))];
    const recent = [message('user', 'v2'), message('assistant', 'call'), message('tool', 'evidence'), message('assistant', 'result')];
    const live = [message('user', 'y'.repeat(900)), message('assistant', 'call'), message('tool', 'z'.repeat(700))];
    const items = [...opening, ...old, ...recent, ...live];
    expect(windowTurns(items, 500)).toEqual([opening[0], ...recent, ...live]);
    expect(windowTurns(items, 100)).toEqual([opening[0], ...live]);
    expect(windowTurns(items, 2_000)).toEqual(items);
  });

  it('preserves both sides of an oversized previous exchange with a recall position', () => {
    const prompt: Parameters<typeof huoxHistory>[0] = [
      { role: 'user', content: [{ type: 'text', text: '旧版代号' }] },
      { role: 'assistant', content: [{ type: 'text', text: '收到旧版' }] },
      { role: 'user', content: [{ type: 'text', text: '本版取代旧版' + '填'.repeat(51_000) + 'NEW_ID' }] },
      { role: 'assistant', content: [{ type: 'text', text: '请确认时长。' }] },
      { role: 'user', content: [{ type: 'text', text: '30秒。' }] },
    ];
    const visible = JSON.stringify(huoxHistory(prompt));
    for (const text of ['第 2 轮', '本版取代旧版', 'NEW_ID', '请确认时长。', '30秒。']) expect(visible).toContain(text);
    expect(visible).not.toContain('旧版代号');
    expect(visible.length).toBeLessThan(48_000);
  });

  it('narrows only the history of a successful recall and keeps the previous exchange and live evidence intact', () => {
    type Prompt = Parameters<typeof huoxHistory>[0];
    const user = (text: string): Prompt[number] => ({ role: 'user', content: [{ type: 'text', text }] });
    const reply: Prompt[number] = { role: 'assistant', content: [{ type: 'text', text: '收到' }] };
    const old = user('甲'.repeat(15_000));
    const prior = user('乙'.repeat(7_000) + '上一轮的约束' + '丙'.repeat(7_000));
    const system: Prompt[number] = { role: 'system', content: 'rules' };
    const prompt = [system, user('编号 A' + '丁'.repeat(25_000)), reply, old, reply, prior, reply, user('找回编号')];
    const call = { toolName: 'readConversationTurn', toolCallId: 'search' };
    const request: Prompt[number] = { role: 'assistant', content: [{ type: 'tool-call', ...call, input: { find: '编号' } }] };
    const result: Prompt[number] = { role: 'tool', content: [{ type: 'tool-result', ...call,
      output: { type: 'json', value: { hits: [{ turn: 1, snippet: '编号 A' }], beforeTurn: null } } }] };
    const live = [...prompt, request, result];
    const original = structuredClone(live);
    expect(huoxHistory(prompt)).toContainEqual(old);
    const visible = huoxHistory(live);
    expect(visible[0]).toEqual(system);
    expect(visible[1]).toMatchObject({ role: 'system', content: expect.stringContaining('第 2 轮') });
    expect(visible.slice(2)).toEqual(live.slice(-5));
    expect(live).toEqual(original);
    expect(huoxHistory([...live, reply, user('下一题')])).toContainEqual(old);

    const failed: Prompt[number] = { role: 'tool', content: [{ type: 'tool-result', ...call,
      output: { type: 'error-text', value: 'failed' } }] };
    expect(huoxHistory([...prompt, request, failed])).toContainEqual(old);
    const other = { toolName: 'getAssetInsight', toolCallId: 'other' };
    const mixed: Prompt = [...prompt,
      { role: 'assistant', content: [{ type: 'tool-call', ...other, input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', ...other, output: { type: 'json', value: {} } }] },
      request, result];
    expect(huoxHistory(mixed)).toContainEqual(old);
  });

  it('retains the source of a legacy web result and exposes its full body only during the live turn', () => {
    const live: Parameters<typeof huoxHistory>[0] = [
      { role: 'user', content: [{ type: 'text', text: 'read the article' }] },
      { role: 'assistant', content: [{ type: 'tool-call', toolName: 'urlFetch', toolCallId: 'web',
        input: { url: 'https://example.org/article' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolName: 'urlFetch', toolCallId: 'web',
        output: { type: 'json', value: { title: 'Article title', content: 'RAW_BODY'.repeat(8000) } } }] },
    ];
    expect(huoxHistory(live)).toEqual(live);
    const projected = JSON.stringify(huoxHistory([...live,
      { role: 'user', content: [{ type: 'text', text: 'what was the link?' }] },
    ]));
    expect(projected).toContain('https://example.org/article');
    expect(projected).toContain('Article title');
    expect(projected).toContain('已省略当时的正文');
    expect(projected).not.toContain('RAW_BODY');
    expect(JSON.stringify(live)).toContain('RAW_BODY');
  });

  it('keeps raw messages intact, frames only the next reply, and never replays private work on public requests', () => {
    type Prompt = Parameters<typeof huoxHistory>[0];
    const user = (text: string): Prompt[number] => ({ role: 'user', content: [{ type: 'text', text }] });
    const assistant: Prompt[number] = { role: 'assistant', content: [{ type: 'text', text: '请发原文' }] };
    const ordinary = [user('原样排版'), assistant, user('待处理文字')];
    const projected = huoxHistory(ordinary);
    expect(projected).toEqual(ordinary);
    const request: Prompt[number] = { role: 'tool', content: [{ type: 'tool-result', toolName: 'requestTaskInput',
      toolCallId: 'ask', output: { type: 'json', value: { task: '改写成一封英文邮件' } } }] };
    const waiting = huoxHistory([ordinary[0]!, request, assistant, ordinary[2]!]);
    expect(JSON.stringify(waiting.at(-1))).toContain('改写成一封英文邮件');
    const interrupted = huoxHistory([ordinary[0]!, request, ordinary[2]!]);
    expect(interrupted.at(-1)).toEqual(waiting.at(-1));
    const failed: Prompt[number] = { role: 'tool', content: [{ type: 'tool-result', toolName: 'requestTaskInput',
      toolCallId: 'ask', output: { type: 'error-text', value: 'failed' } }] };
    expect(huoxHistory([ordinary[0]!, failed, ordinary[2]!]).at(-1)).toEqual(ordinary[2]);
    const completed = huoxHistory([ordinary[0]!, request, assistant, ordinary[2]!, assistant, user('另一个问题')]);
    expect(completed.at(-1)).toEqual(user('另一个问题'));
    expect(completed.at(-2)?.role).toBe('system');
    expect(JSON.stringify(ordinary)).not.toContain('[对话提醒]');
    expect(huoxHistory([...ordinary, assistant])).toEqual([...ordinary, assistant]);
    const privateCall: Prompt[number] = { role: 'assistant', content: [{
      type: 'tool-call', toolName: 'agent-personal-inquiry', toolCallId: 'private', input: {},
    }] };
    const task = [user('private material'), privateCall, assistant];
    expect(huoxHistory(task)).toEqual(task);
    const next = user('public request');
    const after = huoxHistory([...task, next]);
    expect(after.at(-1)).toEqual(next);
    expect(JSON.stringify(after)).toContain('个人课题探索');
    expect(JSON.stringify(after)).not.toContain('private material');
  });
});
