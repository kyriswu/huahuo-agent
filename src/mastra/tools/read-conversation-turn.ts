import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { conversationTurns } from '../memory/huox-history.ts';
import { selectedSpecialist, userMessageText } from '../agents/huox-routing.ts';

// Use the same native message list as the running parent. There is no external
// thread selector and no database lookup. Only conversational text is readable.
export const readConversationTurn = createTool({
  id: 'readConversationTurn',
  description: '从当前对话回读较早一轮的用户原文或助手最终答复。轮次从 1 开始。长文可用 find 定位原词或用 offset 续读。仅在模型上下文缺少所需原文时使用，个人课题由原专项回看。',
  inputSchema: z.strictObject({ turn: z.number().int().positive(), role: z.enum(['user', 'assistant']),
    find: z.string().min(1).max(200).optional(), offset: z.number().int().nonnegative().default(0) }),
  transform: { display: { output: () => ({ status: '已读取历史文字' }) },
    transcript: { output: () => ({ status: '已读取历史文字' }) } },
  execute: async ({ turn, role, find, offset }, { agent, requestContext }) => {
    if (agent?.agentId !== 'huox' || !agent.threadId || !requestContext) throw new Error('CHAT_HISTORY_UNAVAILABLE');
    const owner = getTrustedIdentity(requestContext).userId;
    if (owner !== agent.resourceId) throw new Error('CHAT_HISTORY_UNAVAILABLE');
    const messages = agent.getMessages?.().filter(m => m.threadId === agent.threadId && m.resourceId === owner) ?? [];
    const exchanges = conversationTurns(messages);
    const exchange = exchanges[turn - 1];
    if (!exchange || turn === exchanges.length) throw new Error('CHAT_TURN_UNAVAILABLE');
    const user = exchange[0]!;
    if (user.content.metadata?.materialPrivateInquiry || selectedSpecialist(userMessageText(user)) === 'agent-personal-inquiry'
      || exchange.some(m => m.content.parts.some(p => p.type === 'tool-invocation'
        && p.toolInvocation.toolName === 'agent-personal-inquiry'))) throw new Error('CHAT_TURN_UNAVAILABLE');
    const message = exchange.filter(m => m.role === role).at(-1);
    const parts = message?.content.parts ?? [];
    const lastCall = parts.map(p => p.type).lastIndexOf('tool-invocation');
    const text = parts.slice(lastCall + 1).flatMap(p => p.type === 'text' ? [p.text] : []).join('');
    const start = find ? text.indexOf(find, offset) : offset;
    if (start < 0) return { turn, role, text: '', nextOffset: null };
    const chunk = text.slice(start, start + 6000);
    return { turn, role, start, text: chunk, nextOffset: start + chunk.length < text.length ? start + chunk.length : null };
  },
});
