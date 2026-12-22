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
}).strict();
export type ConversationRecord = z.infer<typeof recordSchema>;
const receipt = z.object({ conversationId: z.string().uuid() });

/** Retry the identical saved-message receipt once; Server orders updates by messageAt. */
export async function recordConversation(identity: TrustedHuahuoIdentity, input: ConversationRecord) {
  const body = recordSchema.parse(input);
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
