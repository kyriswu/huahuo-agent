import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient, ServerRequestError } from './http-client.js';

export const conversationSummarySchema = z.string().trim().min(1)
  .refine(value => [...value].length <= 500 && !value.includes('\0'));
const recordSchema = z.object({
  conversationId: z.string().uuid(),
  title: z.string().trim().min(1).refine(value => [...value].length <= 48 && !value.includes('\0')),
  messageAt: z.iso.datetime(),
  summary: conversationSummarySchema.optional(),
  searchMessages: z.array(z.object({
    messageId: z.string().min(1).max(256),
    role: z.enum(['user', 'assistant']),
    text: z.string().min(1),
    createdAt: z.iso.datetime(),
  }).strict()).min(1).max(2).optional(),
}).strict();
export type ConversationRecord = z.infer<typeof recordSchema>;
export type SearchMessage = NonNullable<ConversationRecord['searchMessages']>[number];
const receipt = z.object({ conversationId: z.string().uuid() });

/** Retry the identical saved-message receipt once; Server orders updates by messageAt. */
export async function recordConversation(identity: TrustedHuahuoIdentity, input: ConversationRecord) {
  // Keep the original receipt within Server's 1 MiB JSON limit even for a very long answer.
  const body = recordSchema.parse(input);
  if (body.searchMessages && Buffer.byteLength(JSON.stringify(body)) > 1_048_576) {
    const user = body.searchMessages.find(message => message.role === 'user');
    body.searchMessages = user ? [user] : undefined;
    if (Buffer.byteLength(JSON.stringify(body)) > 1_048_576) delete body.searchMessages;
  }
  const client = new ServerHttpClient();
  const send = () => client.post('/internal/v1/chat/conversations/record', body, receipt,
    { identity, timeoutMs: 3000 });
  try {
    await send();
  } catch (error) {
    if (!(error instanceof ServerRequestError) ||
      !(error.kind === 'network' || error.kind === 'timeout' || error.retryable || (error.status ?? 0) >= 500)) throw error;
    await send();
  }
}
