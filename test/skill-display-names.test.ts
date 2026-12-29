import type { SkillMetadata } from '@mastra/core/skills';
import type { ChunkType } from '@mastra/core/stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let names: typeof import('../src/mastra/agents/skill-display-names.ts');
let projection: typeof import('../src/mastra/agents/huox-stream.ts');

beforeAll(async () => {
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('MODEL_PROVIDER', 'cliproxy');
  vi.stubEnv('CLIPROXY_BASE_URL', 'http://127.0.0.1:44116/v1');
  vi.stubEnv('CLIPROXY_API_KEY', 'fixture');
  vi.stubEnv('CLIPROXY_MODEL', 'fixture');
  names = await import('../src/mastra/agents/skill-display-names.ts');
  projection = await import('../src/mastra/agents/huox-stream.ts');
});
afterAll(() => vi.unstubAllEnvs());

describe('skill display names from the loaded packages', () => {
  it('loads each catalog once and keeps a snapshot without per-lookup reads', async () => {
    const skill: SkillMetadata = { name: 'sample', path: './sample', description: 'fixture',
      metadata: { display_name: '展示名' } };
    const owner = { listSkills: vi.fn(async () => [skill]) };
    const lookup = await names.loadSkillDisplayNames([owner]);
    skill.metadata!.display_name = 'later';
    for (let i = 0; i < 1000; i++) expect(lookup('sample')).toBe('展示名');
    expect(owner.listSkills).toHaveBeenCalledTimes(1);
    expect(lookup('unknown')).toBeNull();
    expect(lookup('__proto__')).toBeNull();
  });

  it('handles missing labels and rejects conflicting package definitions', async () => {
    const skill: SkillMetadata = { name: 'sample', path: './sample', description: 'fixture' };
    for (const display_name of [undefined, '', '  ', 1, { name: 'invalid' }]) {
      const lookup = await names.loadSkillDisplayNames([{ listSkills: async () => [{ ...skill, metadata: { display_name } }] }]);
      expect(lookup('sample')).toBeNull();
    }
    await expect(names.loadSkillDisplayNames([{ listSkills: async () => [
      { ...skill, metadata: { display_name: '甲' } }, { ...skill, metadata: { display_name: '乙' } },
    ] }])).rejects.toThrow('Conflicting skill display name');
  });

  it('covers all 15 deployed skills, including independent positioning and shared packages', async () => {
    const { creativeAgents } = await import('../src/mastra/agents/creative-agents.ts');
    const { deepPositioningAgent } = await import('../src/mastra/agents/deep-positioning.ts');
    const skills = (await Promise.all([...Object.values(creativeAgents), deepPositioningAgent]
      .map(agent => agent.listSkills()))).flat();
    expect(new Set(skills.map(skill => skill.name)).size).toBe(15);
    for (const skill of skills) {
      expect(typeof skill.metadata?.display_name).toBe('string');
      expect(names.huoxSkillDisplayName(skill.name)).toBe(skill.metadata!.display_name);
    }
    expect(names.huoxSkillDisplayName('an-content-uplift')).toBe('内容升华');
  });

  it('labels direct, nested and pending calls without changing arguments or replay positions', () => {
    const call = { toolName: 'skill', toolCallId: 'one', args: { name: 'an-content-uplift' } };
    const direct = { type: 'tool-call', runId: 'run', from: 'AGENT', payload: call,
      index: 7, offset: 12 } as unknown as ChunkType;
    expect(projection.projectHuoxChunk(direct)).toEqual({ ...direct,
      payload: { ...call, skillNameZh: '内容升华' } });
    const nested = { type: 'tool-output', runId: 'run', from: 'AGENT',
      payload: { toolName: 'agent-creative-refinement', toolCallId: 'parent', output: direct } } as unknown as ChunkType;
    expect(projection.projectHuoxChunk(nested)).toMatchObject({
      payload: { output: { payload: { ...call, skillNameZh: '内容升华' } } },
    });
    const result = { subAgentToolResults: [call], subAgentPendingToolCalls: [call] };
    expect(projection.projectDelegationResult(result, true)).toEqual({
      subAgentToolResults: [{ ...call, skillNameZh: '内容升华' }],
      subAgentPendingToolCalls: [{ ...call, skillNameZh: '内容升华' }],
    });
    expect(call).not.toHaveProperty('skillNameZh');
    expect(projection.projectHuoxChunk(projection.projectHuoxChunk(direct)!))
      .toEqual(projection.projectHuoxChunk(direct));
  });

  it('adds null for unknown skills and leaves non-skill output untouched', () => {
    const call = { toolName: 'skill_read', toolCallId: 'one', args: { skillName: 'retired-skill', path: 'private.md' } };
    const result = projection.projectDelegationResult({ subAgentToolResults: [call,
      { toolName: 'urlFetch', toolCallId: 'two', args: { name: 'an-content-uplift' } }] }, true);
    expect(result?.subAgentToolResults).toEqual([
      { toolName: 'skill_read', toolCallId: 'one', args: { skillName: 'retired-skill' }, skillNameZh: null },
      { toolName: 'urlFetch', toolCallId: 'two', args: {} },
    ]);
    const chunk = { type: 'text-delta', payload: { text: 'skill: an-content-uplift' } } as ChunkType;
    expect(projection.projectHuoxChunk(chunk)).toBe(chunk);
  });

  it('enriches old native and UI history without modifying stored records or user content', () => {
    const call = { toolName: 'skill', toolCallId: 'one', args: { name: 'an-opening-design' }, state: 'result', result: {} };
    const part = { type: 'tool-invocation', toolInvocation: call };
    const parent = { type: 'tool-invocation', toolInvocation: { toolName: 'agent-creative-refinement',
      toolCallId: 'parent', args: {}, state: 'result', result: { subAgentToolResults: [call] } } };
    const history = { messages: [{ role: 'assistant', content: { parts: [part, parent] } },
      { role: 'user', content: { parts: [part] } }],
      uiMessages: [{ role: 'assistant', parts: [part, parent], toolInvocations: [call] }], page: 1 };
    const before = structuredClone(history);
    const enriched = projection.projectHuoxHistory(history) as typeof history;
    expect(enriched.messages[0].content.parts[0].toolInvocation).toMatchObject({ skillNameZh: '开头处理' });
    expect(enriched.uiMessages[0].parts[0].toolInvocation).toMatchObject({ skillNameZh: '开头处理' });
    expect(enriched.uiMessages[0].toolInvocations[0]).toMatchObject({ skillNameZh: '开头处理' });
    expect(enriched.messages[1]).toEqual(before.messages[1]);
    expect(enriched.page).toBe(1);
    expect(history).toEqual(before);
  });
});
