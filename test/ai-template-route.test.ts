import { describe, expect, it, vi } from 'vitest';
import { Mastra } from '@mastra/core';

import { createAiTemplateRoute } from '../src/mastra/routes/ai-templates.js';

vi.mock('../src/mastra/model-config.ts', () => ({ agentModel: 'deepseek/deepseek-v4-flash' }));

const identity = {
  'x-huahuo-user-id': '00000000-0000-4000-8000-000000000001',
  'x-huahuo-session-id': '00000000-0000-4000-8000-000000000002',
  'x-huahuo-auth-method': 'bearer',
};
const input = { prompt: '整理纲要', text: '原文', stream: false };

async function call(route: ReturnType<typeof createAiTemplateRoute>, json: object, authenticated = true, mastra?: Mastra): Promise<Response> {
  const request = new Request('http://agent.test/internal/v1/ai-template-runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authenticated ? identity : {}) },
    body: JSON.stringify(json),
  });
  if (!('handler' in route) || !route.handler) throw new Error('Missing test route handler');
  const response = await route.handler(
    { get: () => mastra, req: { raw: request, header: (name: string) => request.headers.get(name), text: () => request.text() } } as unknown as Parameters<typeof route.handler>[0],
    async () => undefined,
  );
  if (!(response instanceof Response)) throw new Error('Template route did not return a response');
  return response;
}

describe('internal AI template text adapter', () => {
  it('lets the model service choose the output token budget', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'test-deepseek-key');
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const request = new Request(url, init);
      expect(request.url).toMatch(/^https:\/\/api\.deepseek\.com\/(?:v1\/)?chat\/completions$/u);
      const body = await request.json();
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('max_completion_tokens');
      return Response.json({ id: 'test-outline-response', object: 'chat.completion', model: 'deepseek-v4-flash',
        created: 1, choices: [{ index: 0, message: { role: 'assistant', content: '完整纲要' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const response = await call(createAiTemplateRoute(), input, true, new Mastra({ logger: false }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: '完整纲要' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it('requires trusted identity and accepts only the execution contract', async () => {
    const generate = vi.fn(async function* () { yield 'generated'; });
    const route = createAiTemplateRoute(generate);
    expect(route.requiresAuth).toBe(true);
    expect((await call(route, input, false)).status).toBe(401);
    expect((await call(route, { ...input, model: 'client-model' })).status).toBe(400);
    expect((await call(route, { ...input, text: ' ' })).status).toBe(400);
    expect(generate).not.toHaveBeenCalled();
  });

  it('returns the complete text or pulls incremental text and a single terminal result', async () => {
    const route = createAiTemplateRoute(async function* (_context, received) {
      expect(received).toMatchObject({ prompt: input.prompt, text: input.text });
      yield '第一段';
      yield '和第二段';
    });
    const json = await call(route, input);
    expect(await json.json()).toEqual({ text: '第一段和第二段' });

    const streaming = await call(route, { ...input, stream: true });
    expect(streaming.headers.get('content-type')).toContain('application/x-ndjson');
    const events = (await streaming.text()).trim().split('\n').map(line => JSON.parse(line));
    expect(events).toEqual([
      { type: 'delta', text: '第一段' },
      { type: 'delta', text: '和第二段' },
      { type: 'result', text: '第一段和第二段' },
    ]);
  });

  it('preserves long source, instructions and result in both response formats', async () => {
    const prompt = '要求'.repeat(6_500);
    const text = '原稿'.repeat(80_000) + '末句。';
    const route = createAiTemplateRoute(async function* (_context, received) {
      expect(received).toMatchObject({ prompt, text });
      yield text;
      yield '附注。';
    });
    const json = await call(route, { prompt, text, stream: false });
    expect(await json.json()).toEqual({ text: text + '附注。' });
    const stream = await call(route, { prompt, text, stream: true });
    expect(JSON.parse((await stream.text()).trim().split('\n').at(-1)!))
      .toEqual({ type: 'result', text: text + '附注。' });
  });

  it('terminates a failed stream without exposing provider errors', async () => {
    const route = createAiTemplateRoute(async function* () {
      yield 'partial';
      throw new Error('private provider detail');
    });
    const json = await call(route, input);
    expect(json.status).toBe(502);
    expect(await json.json()).toEqual({ error: { code: 'AI_TEMPLATE_GENERATION_FAILED' } });
    const streaming = await call(route, { ...input, stream: true });
    expect((await streaming.text()).trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { type: 'delta', text: 'partial' }, { type: 'error', code: 'AI_TEMPLATE_GENERATION_FAILED' },
    ]);
  });
});
