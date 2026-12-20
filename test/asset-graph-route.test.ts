import { Mastra } from '@mastra/core';
import { expect, it, vi } from 'vitest';
import { createAssetGraphRoute } from '../src/mastra/routes/asset-graph.js';

vi.mock('../src/mastra/model-config.ts', () => ({ agentModel: 'deepseek/deepseek-v4-flash' }));

it('sends bounded, non-thinking JSON requests for extraction and matching', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'test-deepseek-key');
  const requests: Record<string, unknown>[] = [];
  const outputs = [
    {items: [
      {text: '仁与克己复礼', evidence: '克己复礼为仁。', extraEvidence: ['并不存在','仁者爱人。','学而时习之。','见贤思齐。','知者不惑。','己所不欲勿施于人。']},
      {text: '失去根据的说法', evidence: '未出现的内容'},
    ]},
    {selected: [0], displayPriorities: [2]},
    {items: [{text:'错误引用', evidence:'未出现'}]},
    {items: [{text:'比较解释所需的假设',evidence:'优先考虑需要更少假设的解释。'}]},
  ];
  const expected = [
    {items: [{text: '仁与克己复礼', evidence: '克己复礼为仁。', extraEvidence: ['仁者爱人。','学而时习之。','见贤思齐。','知者不惑。']}]},
    {selected: [0], displayPriorities: [2]},
    null,
    {items: [{text:'比较解释所需的假设',evidence:'优先考虑需要更少假设的解释。'}]},
  ];
  vi.stubGlobal('fetch', async (url: RequestInfo, init?: RequestInit) => {
    const request = new Request(url, init);
    expect(new URL(request.url).hostname).toBe('api.deepseek.com');
    requests.push(await request.json());
    return Response.json({
      id: 'test-graph-response',
      object: 'chat.completion',
      model: 'deepseek-v4-flash',
      created: 1,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(outputs[requests.length - 1]) },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    });
  });

  try {
    const route = createAssetGraphRoute();
    if (!('handler' in route) || !route.handler) throw new Error('Missing route handler');
    const mastra = new Mastra({ logger: false });
    const inputs = [
      { step: 'extract', text: '克己复礼为仁。仁者爱人。学而时习之。见贤思齐。知者不惑。己所不欲勿施于人。' },
      { step: 'select', candidates: [{source: '克己复礼为仁。', excerpt: '仁者爱人。'}] },
      { step: 'extract', text: '克己复礼为仁。' },
      { step: 'extract', text: '# 奥卡姆剃刀\n\n优先考虑需要更少假设的解释。' },
    ];
    for (const [index, input] of inputs.entries()) {
      const request = new Request('http://agent.test/internal/v1/asset-graph', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-huahuo-user-id': '00000000-0000-4000-8000-000000000001',
          'x-huahuo-session-id': '00000000-0000-4000-8000-000000000002',
          'x-huahuo-auth-method': 'bearer',
          ...(index === 3 ? {'x-huahuo-graph-retry': '1'} : {}),
        },
        body: JSON.stringify(input),
      });
      const response = await route.handler({
        get: () => mastra,
        req: { raw: request, header: (name: string) => request.headers.get(name), text: () => request.text() },
      } as unknown as Parameters<typeof route.handler>[0], async () => undefined);
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) throw new Error('Missing route response');
      if (index === 2) {
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({error:{code:'ASSET_GRAPH_INVALID_EXTRACTION'}});
      } else {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ...expected[index], usage: { input: 50, output: 10 } });
      }
    }
    expect(requests).toHaveLength(4);
    for (const [index, request] of requests.entries()) {
      expect(request).toMatchObject({ thinking: { type: 'disabled' } });
      expect(request.max_tokens ?? request.max_completion_tokens).toBe(index === 1 ? 128 : index === 3 ? 512 : 1280);
    }
    for (const dimension of ['实体','概念','事件与情境','关系与机制','命题与观点'])
      expect(JSON.stringify(requests[0]?.messages)).toContain(dimension);
    expect(JSON.stringify(requests[3]?.messages)).toContain('0至3项');
    expect(JSON.stringify(requests[1]?.messages)).toContain('克己复礼为仁。');
    expect(JSON.stringify(requests[1]?.messages)).toContain('仁者爱人。');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
