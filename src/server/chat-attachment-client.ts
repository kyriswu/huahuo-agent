import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient } from './http-client.js';

export const attachmentMessageSchema = z.object({
  threadId: z.string().uuid(),
  messageId: z.string().uuid(),
});
export const attachmentPointerSchema = z.object({
  resourceId: z.string().uuid(),
  sourceMessageId: z.string().uuid().optional(),
}).strict();
export const attachmentReceiptSchema = z.object({
  resourceId: z.string().uuid(),
  fileName: z.string(),
  mimeType: z.string(),
  kind: z.enum(['image', 'document']),
  state: z.enum(['ready', 'processing', 'failed']),
  taskId: z.string().uuid().optional(),
  errorCode: z.string().optional(),
  pageCount: z.number().int().positive().optional(),
});
export type AttachmentReceipt = z.infer<typeof attachmentReceiptSchema>;
type MessageRef = z.infer<typeof attachmentMessageSchema>;
type AttachmentPointer = z.infer<typeof attachmentPointerSchema>;

export const prepareAttachmentSchema = attachmentMessageSchema.extend({
  resourceId: z.string().uuid(),
  statusOnly: z.boolean().optional(),
  retryOfTaskId: z.string().uuid().optional(),
}).strict();
export const removeAttachmentSchema = prepareAttachmentSchema.pick({ threadId: true, messageId: true, resourceId: true });

const textFields = {
  text: z.string().max(100_000),
  totalChars: z.number().int().positive(),
  truncated: z.boolean(),
};
const completePrefix = ({ text, totalChars, truncated }: z.infer<z.ZodObject<typeof textFields>>) =>
  [...text].length === Math.min(totalChars, 50_000) && truncated === (totalChars > 50_000);
const attachmentReadSchema = z.union([
  attachmentReceiptSchema.extend({ kind: z.literal('image'), state: z.literal('ready'), url: z.string().url() }),
  attachmentReceiptSchema.extend({ kind: z.literal('document'), state: z.literal('ready'), ...textFields }).refine(completePrefix),
]);
const assetReadSchema = z.object({
  contentAssetId: z.string().uuid(), title: z.string(), partRevisionId: z.string().uuid(), ...textFields,
}).refine(completePrefix);

export class ChatAttachmentClient {
  constructor(private readonly identity: TrustedHuahuoIdentity, private readonly http = new ServerHttpClient()) {}

  prepare(input: z.infer<typeof prepareAttachmentSchema>, signal?: AbortSignal) {
    return this.http.post('/internal/v1/chat/attachments/prepare', input, attachmentReceiptSchema, { identity: this.identity, signal });
  }

  commit(input: MessageRef & { attachments: AttachmentPointer[] }, signal?: AbortSignal) {
    return this.http.post('/internal/v1/chat/attachments/refs', { ...input, action: 'commit' },
      z.object({ attachments: z.array(attachmentReceiptSchema.extend({ url: z.string().url().optional() })) }),
      { identity: this.identity, signal });
  }

  remove(input: z.infer<typeof removeAttachmentSchema>, signal?: AbortSignal) {
    return this.http.post('/internal/v1/chat/attachments/refs', { ...input, action: 'remove' },
      z.object({ removed: z.literal(true) }), { identity: this.identity, signal });
  }

  read(input: MessageRef & { resourceId: string }, signal?: AbortSignal) {
    return this.http.post('/internal/v1/chat/attachments/read', input, attachmentReadSchema, { identity: this.identity, signal });
  }

  readAsset(contentAssetId: string, signal?: AbortSignal) {
    return this.http.post('/internal/v1/content-assets/read', { contentAssetId }, assetReadSchema, { identity: this.identity, signal });
  }
}
