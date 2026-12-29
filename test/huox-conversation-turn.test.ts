import { randomUUID } from 'node:crypto';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { expect, it } from 'vitest';
import { applyTrustedIdentity } from '../src/auth/mastra-auth.ts';
import { readTrustedIdentity } from '../src/auth/trusted-identity.ts';
import { readConversationTurn } from '../src/mastra/tools/read-conversation-turn.ts';

it('reads an earlier public exchange in this thread under the current owner', async () => {
  const resourceId = randomUUID(), threadId = randomUUID();
  const requestContext = new RequestContext();
  applyTrustedIdentity(requestContext, readTrustedIdentity({ 'x-huahuo-user-id': resourceId,
    'x-huahuo-session-id': randomUUID(), 'x-huahuo-auth-method': 'bearer' }));
  const list = new MessageList({ threadId, resourceId });
  for (const [i, content] of ['x'.repeat(6100) + '编号 WJ-835', '收到', '所选能力：个人课题探索\n请看资料',
    '私有交付', '请核对编号'].entries()) {
    list.add({ id: randomUUID(), role: i % 2 ? 'assistant' : 'user', content }, 'input');
  }
  const messages = list.get.input.db();
  const agent = { agentId: 'huox', resourceId, threadId, runId: randomUUID(),
    toolCallId: randomUUID(), messages, getMessages: () => messages, suspend: async () => {} };
  const read = (turn: number, role: 'user' | 'assistant', find?: string, scope = agent) =>
    readConversationTurn.execute!({ turn, role, find, offset: 0 }, { agent: scope, requestContext });
  expect(await read(1, 'user')).toMatchObject({ nextOffset: 6000 });
  expect(await read(1, 'user', '编号')).toMatchObject({ text: '编号 WJ-835', nextOffset: null });
  expect(await read(1, 'assistant')).toMatchObject({ text: '收到' });
  const search = (find: string, role?: 'user' | 'assistant', beforeTurn?: number) =>
    readConversationTurn.execute!({ find, role, beforeTurn, offset: 0 }, { agent, requestContext });
  expect(await search('编号')).toEqual({
    hits: [{ turn: 1, role: 'user', start: 6020, snippet: 'x'.repeat(80) + '编号 WJ-835', truncated: true }], beforeTurn: null,
  });
  expect(await search('收到', 'user')).toMatchObject({ hits: [] });
  expect(await search('收到', 'assistant')).toMatchObject({ hits: [{ turn: 1, role: 'assistant', snippet: '收到', truncated: false }] });
  expect(await search('私有')).toMatchObject({ hits: [] });
  expect(await search('请看资料')).toMatchObject({ hits: [] });
  expect(await search('请核对')).toMatchObject({ hits: [] });
  expect(await search('编号', undefined, 1)).toMatchObject({ hits: [] });
  await expect(search('  ')).rejects.toThrow('CHAT_SEARCH_KEYWORD_REQUIRED');
  await expect(read(2, 'assistant')).rejects.toThrow('CHAT_TURN_UNAVAILABLE');
  await expect(read(3, 'user')).rejects.toThrow('CHAT_TURN_UNAVAILABLE');
  await expect(read(1, 'user', undefined, { ...agent, threadId: randomUUID() })).rejects.toThrow('CHAT_TURN_UNAVAILABLE');
  await expect(read(1, 'user', undefined, { ...agent, resourceId: randomUUID() })).rejects.toThrow('CHAT_HISTORY_UNAVAILABLE');
  for (let i = 3; i <= 9; i++) {
    messages.push({ ...messages[1]!, id: randomUUID() }, { ...messages[0]!, id: randomUUID() });
  }
  expect(await search('收到')).toMatchObject({
    hits: [9, 8, 7, 6, 5].map(turn => ({ turn })), beforeTurn: 5,
  });
  expect(await search('收到', undefined, 5)).toMatchObject({
    hits: [4, 3, 1].map(turn => ({ turn })), beforeTurn: null,
  });
});
