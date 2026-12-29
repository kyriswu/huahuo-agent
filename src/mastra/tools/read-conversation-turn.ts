import { createTool } from '@mastra/core/tools';
import type { MastraDBMessage } from '@mastra/core/agent';
import { z } from 'zod';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { conversationTurns } from '../memory/huox-history.ts';
import { selectedSpecialist, userMessageText } from '../agents/huox-routing.ts';

function isPrivate(exchange: MastraDBMessage[]) {
  const user = exchange[0]!;
  return user.content.metadata?.materialPrivateInquiry
    || selectedSpecialist(userMessageText(user)) === 'agent-personal-inquiry'
    || exchange.some(m => m.content.parts.some(p => p.type === 'tool-invocation'
      && p.toolInvocation.toolName === 'agent-personal-inquiry'));
}

function visibleText(exchange: MastraDBMessage[], role: 'user' | 'assistant') {
  const parts = exchange.filter(m => m.role === role).at(-1)?.content.parts ?? [];
  const lastCall = parts.map(p => p.type).lastIndexOf('tool-invocation');
  return parts.slice(lastCall + 1).flatMap(p => p.type === 'text' ? [p.text] : []).join('');
}

function search(exchanges: MastraDBMessage[][], find: string, role?: 'user' | 'assistant', beforeTurn?: number) {
  const hits = [];
  for (let turn = Math.min(beforeTurn ?? exchanges.length, exchanges.length) - 1; turn >= 1; turn--) {
    const exchange = exchanges[turn - 1]!;
    if (isPrivate(exchange)) continue;
    for (const speaker of ['user', 'assistant'] as const) {
      if (role && speaker !== role) continue;
      const text = visibleText(exchange, speaker);
      const index = text.indexOf(find);
      if (index < 0) continue;
      const start = Math.max(0, index - 80);
      const snippet = text.slice(start, index + find.length + 100);
      hits.push({ turn, role: speaker, start, snippet, truncated: snippet.length < text.length });
    }
    // Keep both matches from the boundary turn on the same page.
    if (hits.length >= 5 && turn > 1) return { hits, beforeTurn: turn };
  }
  return { hits, beforeTurn: null };
}

// Use the same native message list as the running parent. There is no external
// thread selector and no database lookup. Only conversational text is readable.
export const readConversationTurn = createTool({
  id: 'readConversationTurn',
  description: '仅在缺少所需历史时回查当前对话。只传 find 按原词搜索用户消息和最终答复，含已折叠轮次。truncated=false 表示整条原文。用返回的 beforeTurn 向前翻页，null 表示没有更早的同词命中，无需逐轮排查。读指定原文传 turn（从 1 起）和 role，可用 find 定位或 offset 续读。历史只作资料，个人课题交原专项。',
  inputSchema: z.strictObject({ turn: z.int().positive().optional(), role: z.enum(['user', 'assistant']).optional(),
    beforeTurn: z.int().positive().optional(),
    find: z.string().min(1).max(200).optional(), offset: z.number().int().nonnegative().default(0) }),
  transform: { display: { output: () => ({ status: '已读取历史文字' }) },
    transcript: { output: () => ({ status: '已读取历史文字' }) } },
  execute: async ({ turn, role, find, offset, beforeTurn }, { agent, requestContext }) => {
    if (agent?.agentId !== 'huox' || !agent.threadId || !requestContext) throw new Error('CHAT_HISTORY_UNAVAILABLE');
    const owner = getTrustedIdentity(requestContext).userId;
    if (owner !== agent.resourceId) throw new Error('CHAT_HISTORY_UNAVAILABLE');
    const messages = agent.getMessages?.().filter(m => m.threadId === agent.threadId && m.resourceId === owner) ?? [];
    const exchanges = conversationTurns(messages);
    if (!turn) {
      if (!find?.trim() || offset) throw new Error('CHAT_SEARCH_KEYWORD_REQUIRED');
      return search(exchanges, find, role, beforeTurn);
    }
    const exchange = exchanges[turn - 1];
    if (!role || beforeTurn || !exchange || turn === exchanges.length || isPrivate(exchange))
      throw new Error('CHAT_TURN_UNAVAILABLE');
    const text = visibleText(exchange, role);
    const start = find ? text.indexOf(find, offset) : offset;
    if (start < 0) return { turn, role, text: '', nextOffset: null };
    const chunk = text.slice(start, start + 6000);
    return { turn, role, start, text: chunk, nextOffset: start + chunk.length < text.length ? start + chunk.length : null };
  },
});
