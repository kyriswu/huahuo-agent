import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient } from './http-client.js';

// Mastra IDs are opaque strings, including older non-UUID threads/messages.
const id = z.string().min(1).max(255);
const state = z.discriminatedUnion('status', [
  z.object({ status: z.literal('saved'), contentAssetId: z.string().uuid() }).strict(),
  z.object({ status: z.literal('deleted'), contentAssetId: z.string().uuid() }).strict(),
  z.object({ status: z.literal('not_saved'), contentAssetId: z.null() }).strict(),
  z.object({ status: z.literal('unknown'), contentAssetId: z.null() }).strict(),
]);
export type MessageAssetState = z.infer<typeof state>;
const query = z.object({ threadId: id, messageIds: z.array(id).min(1).max(100) }).strict();
const response = z.object({ threadId: id,
  items: z.array(z.object({ messageId: id, assetSave: state }).strict()).max(100),
}).strict();

/** Server owns the association and its uniqueness; this endpoint is read-only. */
export async function queryMessageAssets(identity: TrustedHuahuoIdentity,
  input: z.infer<typeof query>, signal?: AbortSignal): Promise<Map<string, MessageAssetState>> {
  const body = query.parse(input);
  const result = await new ServerHttpClient().post('/internal/v1/chat/message-assets/query', body, response,
    { identity, signal, timeoutMs: 1500 });
  const ids = new Set(body.messageIds);
  if (result.threadId !== body.threadId || result.items.length !== ids.size ||
    new Set(result.items.map(item => item.messageId)).size !== ids.size ||
    result.items.some(item => !ids.has(item.messageId))) throw new Error('CHAT_MESSAGE_ASSET_RESPONSE_MISMATCH');
  return new Map(result.items.map(item => [item.messageId, item.assetSave]));
}
