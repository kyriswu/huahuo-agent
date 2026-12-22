import { AsyncLocalStorage } from 'node:async_hooks';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { OutputProcessor } from '@mastra/core/processors';
import type { Middleware } from '@mastra/core/server';
import type { Memory } from '@mastra/memory';
import { z } from 'zod';
import { getTrustedIdentity } from '../auth/mastra-auth.js';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { logger } from '../logging.js';
import { ServerRequestError } from '../server/http-client.js';
import { recordConversation } from '../server/chat-conversation-client.js';
import { generateConversationSummary } from './huox-conversation-summary.js';
import { podLifecycle } from './pod-lifecycle.js';

interface ConversationTurn {
  identity: TrustedHuahuoIdentity;
  threadId: string;
  messageId?: string;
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

// Existing Server Worker requests predate App message IDs. Accept only its
// known envelope, then validate the native saved message and its owner below.
const workerTurn = z.object({
  runId: z.undefined().optional(),
  memory: z.object({ thread: z.string().uuid(), resource: z.string().uuid() }),
  messages: z.array(z.object({ role: z.literal('user'),
    content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]),
  })).length(1),
});

/** App and Server Worker parent streams share the same list/summary receipt. */
export const huoxConversationMiddleware: Middleware = async (context, next) => {
  if (context.req.method !== 'POST' || context.req.path !== '/api/agents/huox/stream') return next();
  const body: unknown = await context.req.raw.clone().json().catch(() => null);
  const parsed = appTurn.safeParse(body);
  if (!parsed.success) {
    const worker = workerTurn.safeParse(body);
    if (!worker.success) return next();
    const identity = getTrustedIdentity(context.get('requestContext'));
    if (worker.data.memory.resource !== identity.userId) return next();
    return conversationTurn.run({ identity, threadId: worker.data.memory.thread,
      title: titleFor(worker.data.messages[0].content) }, next);
  }
  if (parsed.data.messages[0].id !== parsed.data.runId) return next();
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

function reportFailure(event: string, error: unknown) {
  logger.warn(event, { outcome: 'error',
    ...(error instanceof ServerRequestError ? { code: error.code, statusCode: error.status } : {}) });
}

/** Runs after Mastra's native message-history persistence. */
export function conversationRecorder(memory: Memory, turn: ConversationTurn): OutputProcessor {
  return {
    id: 'huox-conversation-record',
    async processOutputResult({ messageList, result, agent }) {
      const input = messageList.get.input.db().find(message => belongs(message, turn) &&
        (!turn.messageId || message.id === turn.messageId));
      if (!input) return messageList;
      try {
        const storage = await memory.storage.getStore('memory');
        const saved = (await storage?.listMessagesById({ messageIds: [input.id] }))?.messages[0];
        if (!saved || !belongs(saved, turn)) return messageList;
        const first = messageList.get.remembered.db().find(message => belongs(message, turn)) ?? saved;
        const receipt = { conversationId: turn.threadId, title: titleFor(first.content.parts),
          messageAt: saved.createdAt.toISOString() };
        // Snapshot this run before starting asynchronous work. Loading the thread
        // later could include a newer turn while reporting this turn's messageAt.
        const transcript = JSON.stringify(messageList.get.all.db()
          .filter(message => message.threadId === turn.threadId && message.resourceId === turn.identity.userId &&
            (message.role === 'user' || message.role === 'assistant'))
          .map(message => ({ role: message.role, text: message.content.parts
            .filter(part => part.type === 'text').map(part => part.text).join('') }))
          .filter(message => message.text.trim()));
        await recordConversation(turn.identity, receipt);
        if (result.finishReason === 'stop' && agent) {
          // No request abort signal: a disconnected reader must not cancel saved
          // conversation work. Pod draining still waits for generation and reporting.
          podLifecycle.waitUntil((async () => {
            try {
              const summary = await generateConversationSummary(transcript, agent.getMastraInstance());
              await recordConversation(turn.identity, { ...receipt, summary });
            } catch (error) {
              reportFailure('chat.conversation.summary_failed', error);
            }
          })());
        }
      } catch (error) {
        // The chat transcript has already been saved; list registration can be retried independently.
        reportFailure('chat.conversation.record_failed', error);
      }
      return messageList;
    },
  };
}
