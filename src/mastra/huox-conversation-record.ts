import { AsyncLocalStorage } from 'node:async_hooks';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { OutputProcessor } from '@mastra/core/processors';
import type { Middleware } from '@mastra/core/server';
import type { Memory } from '@mastra/memory';
import { z } from 'zod';
import { getTrustedIdentity } from '../auth/mastra-auth.js';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { logger } from '../logging.js';
import { ServerHttpClient, ServerRequestError } from '../server/http-client.js';

interface ConversationTurn {
  identity: TrustedHuahuoIdentity;
  threadId: string;
  messageId: string;
  title: string;
}

export const conversationTurn = new AsyncLocalStorage<ConversationTurn>();

const appTurn = z.object({
  runId: z.string().uuid(),
  memory: z.object({ thread: z.string().uuid() }),
  messages: z.array(z.object({
    id: z.string().uuid(), role: z.literal('user'),
    content: z.string().optional().catch(undefined),
    parts: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional().catch(undefined),
  })).length(1),
});

/** Only the App's native HuoX parent stream needs a Server list entry.
 * The Server's existing chat worker already maintains its own conversations.
 */
export const huoxConversationMiddleware: Middleware = async (context, next) => {
  if (context.req.method !== 'POST' || context.req.path !== '/api/agents/huox/stream') return next();
  const parsed = appTurn.safeParse(await context.req.raw.clone().json().catch(() => null));
  if (!parsed.success || parsed.data.messages[0].id !== parsed.data.runId) return next();
  const message = parsed.data.messages[0];
  return conversationTurn.run({
    identity: getTrustedIdentity(context.get('requestContext')),
    threadId: parsed.data.memory.thread,
    messageId: parsed.data.runId,
    title: titleFor(message.content ?? message.parts ?? []),
  }, next);
};

function belongs(message: MastraDBMessage, turn: ConversationTurn): boolean {
  return message.role === 'user' && message.threadId === turn.threadId &&
    message.resourceId === turn.identity.userId;
}

function titleFor(content: string | { type: string; text?: string }[]): string {
  const raw = typeof content === 'string' ? content : content.map(part => part.type === 'text' ? part.text : '').join('');
  const text = raw.replace(/^所选能力：[^\r\n]*\r?\n/u, '').replace(/\0/gu, '').trim();
  return [...text].slice(0, 48).join('') || '新聊天';
}

const conversationReceipt = z.object({ conversationId: z.string().uuid() });

/** The same saved message may be reported twice if the first receipt was lost. */
async function record(turn: ConversationTurn, message: MastraDBMessage, title: string) {
  const client = new ServerHttpClient();
  const input = { conversationId: turn.threadId, title, messageAt: message.createdAt.toISOString() };
  const send = () => client.post('/internal/v1/chat/conversations/record', input, conversationReceipt,
    { identity: turn.identity, timeoutMs: 3000 });
  try {
    await send();
  } catch (error) {
    if (!(error instanceof ServerRequestError) ||
      !(error.kind === 'network' || error.kind === 'timeout' || error.retryable || (error.status ?? 0) >= 500)) throw error;
    await send();
  }
}

/** Runs after Mastra's native message-history persistence. */
export function conversationRecorder(memory: Memory, turn: ConversationTurn): OutputProcessor {
  return {
    id: 'huox-conversation-record',
    async processOutputResult({ messageList }) {
      if (!messageList.get.input.db().some(message => message.id === turn.messageId)) return messageList;
      try {
        const storage = await memory.storage.getStore('memory');
        const saved = (await storage?.listMessagesById({ messageIds: [turn.messageId] }))?.messages[0];
        if (!saved || !belongs(saved, turn)) return messageList;
        const first = messageList.get.remembered.db().find(message => belongs(message, turn)) ?? saved;
        await record(turn, saved, titleFor(first.content.parts));
      } catch (error) {
        // The chat transcript has already been saved; list registration can be retried independently.
        logger.warn('chat.conversation.record_failed', { outcome: 'error',
          ...(error instanceof ServerRequestError ? { code: error.code, statusCode: error.status } : {}) });
      }
      return messageList;
    },
  };
}
