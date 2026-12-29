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

describe('internal AI template adapter', () => {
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

  it.each([
    { stream:false, mixed:false }, { stream:false, mixed:true }, { stream:true, mixed:true },
  ])('sends a complete ordered text/image message in one model call ($stream, $mixed)', async ({stream,mixed}) => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'test-deepseek-key');
    const imageA = 'https://bucket.oss-cn-beijing.aliyuncs.com/first.png?Signature=a';
    const imageB = 'https://bucket.oss-cn-beijing.aliyuncs.com/second.png?Signature=b';
    const content = mixed ? [
      { type: 'text', text: '标题：读数\n\n调校前' },
      { type: 'image', imageUrl: imageA, mimeType: 'image/png' },
      { type: 'text', text: '调校后' },
      { type: 'image', imageUrl: imageB, mimeType: 'image/png' },
    ] : [{ type: 'image', imageUrl: imageA, mimeType: 'image/png' }];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const request = new Request(url, init);
      expect(request.url).toMatch(/^https:\/\/api\.deepseek\.com\/(?:v1\/)?chat\/completions$/u);
      const body = await request.json();
      const expected = mixed ? [
          { type: 'text', text: '标题：读数\n\n调校前' },
          { type: 'image_url', image_url: { url: imageA } },
          { type: 'text', text: '调校后' },
          { type: 'image_url', image_url: { url: imageB } },
      ] : [{ type: 'image_url', image_url: { url: imageA } }];
      expect(body.messages.filter((message: { role: string }) => message.role === 'user')).toEqual([
        { role: 'user', content: expected },
      ]);
      const common = { id: 'fixture-outline', model: 'deepseek-v4-flash', created: 1 };
      if (!stream) return Response.json({ ...common, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '完整纲要' }, finish_reason: 'stop' }] });
      const chunks = [{ delta: { role: 'assistant', content: '完整纲要' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }];
      return new Response(chunks.map(choice => 'data: ' + JSON.stringify({
        ...common, object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }],
      }) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const response = await call(createAiTemplateRoute(), { prompt: input.prompt, content, stream }, true, new Mastra({ logger: false }));
      expect(response.status).toBe(200);
      if (stream) expect(JSON.parse((await response.text()).trim().split('\n').at(-1)!)).toEqual({ type: 'result', text: '完整纲要' });
      else expect(await response.json()).toEqual({ text: '完整纲要' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it('admits an image without text but rejects internal URLs and ambiguous sources', async () => {
    const generate = vi.fn(async function* () { yield '图中概要'; });
    const route = createAiTemplateRoute(generate);
    const image = { type: 'image', imageUrl: 'https://bucket.oss-cn-beijing.aliyuncs.com/only.png', mimeType: 'image/png' };
    const request = { prompt: input.prompt, stream: false, content: [image] };
    expect(await (await call(route, request)).json()).toEqual({ text: '图中概要' });
    expect((await call(route, { ...request, text: '重复输入' })).status).toBe(400);
    for (const imageUrl of ['asset://100', 'https://bucket.oss-cn-beijing-internal.aliyuncs.com/only.png', 'http://127.0.0.1/only.png']) {
      expect((await call(route, { ...request, content: [{ ...image, imageUrl }] })).status).toBe(400);
    }
    expect(generate).toHaveBeenCalledTimes(1);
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
