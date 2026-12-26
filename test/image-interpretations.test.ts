import { describe, expect, it, vi } from 'vitest';
import { Mastra } from '@mastra/core';
import { createImageInterpretationRoute } from '../src/mastra/routes/image-interpretations.js';

const identity = { 'x-huahuo-user-id': '00000000-0000-4000-8000-000000000001',
  'x-huahuo-session-id': '00000000-0000-4000-8000-000000000002', 'x-huahuo-auth-method': 'bearer' };
const input = { prompt: '提取图中文字', imageUrl: 'https://bucket.oss-cn-beijing.aliyuncs.com/object.png?Expires=1797000000&Signature=encoded%2Bsignature%2F%3D', mimeType: 'image/png' };
async function call(route: ReturnType<typeof createImageInterpretationRoute>, value: object, auth = true, mastra?: Mastra) {
  const request = new Request('http://agent.test/internal/v1/image-interpretations', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? identity : {}) }, body: JSON.stringify(value),
  });
  if (!('handler' in route) || !route.handler) throw new Error('Missing handler');
  const response = await route.handler({ get: () => mastra, req: { raw: request, header: (name: string) => request.headers.get(name),
    text: () => request.text() } } as unknown as Parameters<typeof route.handler>[0], async () => undefined);
  if (!(response instanceof Response)) throw new Error('Missing response');
  return response;
}
describe('stateless single-image model adapter', () => {
  it('passes the signed OSS URL to the DeepSeek HTTP request without fetching the image', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'test-deepseek-key');
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const request = new Request(url, init);
      expect(request.url).toMatch(/^https:\/\/api\.deepseek\.com\/(?:v1\/)?chat\/completions$/u);
      expect(request.method).toBe('POST');
      const body = await request.json();
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('max_completion_tokens');
      expect(body).toMatchObject({ model: 'deepseek-flash', messages: [
        { role: 'system', content: expect.stringContaining(input.prompt) },
        { role: 'user', content: [
          { type: 'image_url', image_url: { url: input.imageUrl } },
          { type: 'text', text: expect.any(String) },
        ] },
      ] });
      return Response.json({ id: 'test-deepseek-response', object: 'chat.completion', model: 'deepseek-flash',
        created: 1, choices: [{ index: 0, message: { role: 'assistant', content: '图中文字' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const response = await call(createImageInterpretationRoute(), input, true, new Mastra({ logger: false }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: '图中文字' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
  it('requires trusted identity and passes exactly one image and the configured prompt', async () => {
    const generate = vi.fn(async () => '  图片中的文字  ');
    const route = createImageInterpretationRoute(generate);
    expect(route.requiresAuth).toBe(true);
    expect((await call(route, input, false)).status).toBe(401);
    expect(generate).not.toHaveBeenCalled();
    const response = await call(route, input);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: '图片中的文字' });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(input, expect.any(AbortSignal));
  });
  it.each([
    { imageUrl: 'http://127.0.0.1/private' }, { imageUrl: 'https://example.com/image.png' },
    { imageUrl: 'https://bucket.oss-cn-beijing-internal.aliyuncs.com/image' },
    { imageUrl: 'https://bucket.oss-cn-beijing.aliyuncs.com.evil.test/image' },
    { imageUrl: 'https://user:pass@bucket.oss-cn-beijing.aliyuncs.com/image' },
    { imageUrl: ['https://bucket.oss-cn-beijing.aliyuncs.com/image'] },
    { imageUrl: 'data:image/png;base64,AAAA' }, { mimeType: 'image/svg+xml' }, { prompt: ' ' },
    { images: [input.imageUrl] }, { model: 'client-model' },
  ])('rejects invalid or caller-expanded input (case %#)', async patch => {
    const generate = vi.fn(async () => 'unused');
    expect((await call(createImageInterpretationRoute(generate), { ...input, ...patch })).status).toBe(400);
    expect(generate).not.toHaveBeenCalled();
  });
  it('preserves long instructions and interpretations', async () => {
    const prompt = '素材'.repeat(15_000) + '提取文末。';
    const text = '段落'.repeat(8_000) + '最后一行。';
    const route = createImageInterpretationRoute(async received => {
      expect(received.prompt).toBe(prompt);
      return text;
    });
    const response = await call(route, { ...input, prompt });
    expect(await response.json()).toEqual({ text });
  });
  it('returns generic errors for model failures and invalid outputs', async () => {
    for (const generate of [async () => { throw new Error('secret provider detail'); },
      async () => '', async () => 'bad\u0000text']) {
      const response = await call(createImageInterpretationRoute(generate), input);
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: { code: 'IMAGE_INTERPRETATION_FAILED' } });
    }
  });
});
