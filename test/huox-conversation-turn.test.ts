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
  await expect(read(2, 'assistant')).rejects.toThrow('CHAT_TURN_UNAVAILABLE');
  await expect(read(3, 'user')).rejects.toThrow('CHAT_TURN_UNAVAILABLE');
  await expect(read(1, 'user', undefined, { ...agent, threadId: randomUUID() })).rejects.toThrow('CHAT_TURN_UNAVAILABLE');
  await expect(read(1, 'user', undefined, { ...agent, resourceId: randomUUID() })).rejects.toThrow('CHAT_HISTORY_UNAVAILABLE');
});
