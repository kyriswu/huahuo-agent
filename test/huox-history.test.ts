import { describe, expect, it } from 'vitest';
import { huoxHistory, windowTurns } from '../src/mastra/memory/huox-history.ts';

describe('HuoX model history', () => {
  it('keeps the opening, whole recent turns, and the live turn even when the live input exceeds budget', () => {
    const message = (role: string, text: string) => ({ role, text });
    const opening = [message('system', 'rules'), message('user', 'brief'), message('assistant', 'ok')];
    const old = [message('user', 'outdated'), message('assistant', 'x'.repeat(800))];
    const recent = [message('user', 'v2'), message('assistant', 'call'), message('tool', 'evidence'), message('assistant', 'result')];
    const live = [message('user', 'y'.repeat(900)), message('assistant', 'call'), message('tool', 'z'.repeat(700))];
    const items = [...opening, ...old, ...recent, ...live];
    expect(windowTurns(items, 500)).toEqual([...opening, ...recent, ...live]);
    expect(windowTurns(items, 100)).toEqual([opening[0], ...live]);
    expect(windowTurns(items, 2_000)).toEqual(items);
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
    expect(JSON.stringify(projected)).toContain('[对话提醒]');
    expect(JSON.stringify(ordinary)).not.toContain('[对话提醒]');
    expect(huoxHistory([...ordinary, assistant])).toEqual([...ordinary, assistant]);
    const privateCall: Prompt[number] = { role: 'assistant', content: [{
      type: 'tool-call', toolName: 'agent-personal-inquiry', toolCallId: 'private', input: {},
    }] };
    const task = [user('private material'), privateCall, assistant];
    expect(huoxHistory(task)).toEqual(task);
    const next = user('public request');
    expect(huoxHistory([...task, next])).toEqual([next]);
  });
});
