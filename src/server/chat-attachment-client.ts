import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { ServerHttpClient } from './http-client.js';
import { modelContentPart } from '../contracts/model-content.js';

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
  text: z.string().min(1),
  totalChars: z.number().int().positive(),
  truncated: z.boolean(),
};
const completePrefix = ({ text, totalChars, truncated }: z.infer<z.ZodObject<typeof textFields>>) =>
  truncated ? [...text].length < totalChars : [...text].length === totalChars;
export const fileReadSelectionSchema = z.object({
  mode: z.enum(['summary', 'full', 'range', 'search']).default('summary'),
  startOffset: z.number().int().nonnegative().optional().describe('UTF-16 start position for range, or the nextOffset from a previous full read.'),
  endOffset: z.number().int().positive().optional().describe('Exclusive UTF-16 end position for range only.'),
  query: z.string().trim().min(1).max(2_000).optional().describe('For search only. One short keyword or contiguous phrase in the document language.'),
  limit: z.number().int().min(1).max(50).optional().describe('For search only. Maximum hits to return; start with a few relevant hits.'),
});
export type FileReadSelection = z.infer<typeof fileReadSelectionSchema>;
export type VersionedFileSelection = FileReadSelection & { documentVersion: string };

const fileFields = {
  mode: z.enum(['summary', 'full', 'range', 'search']),
  documentId: z.string().uuid(),
  documentVersion: z.string().regex(/^[a-f0-9]{64}$/u),
  offsetUnit: z.literal('utf16'),
  sourceLength: z.number().int().positive(),
  chunkCount: z.number().int().positive(),
  totalChars: z.number().int().positive(),
  text: z.string(),
  truncated: z.boolean(),
  startOffset: z.number().int().nonnegative().optional(),
  endOffset: z.number().int().positive().optional(),
  nextOffset: z.number().int().positive().nullable().optional(),
  matches: z.array(z.object({
    chunkId: z.string().regex(/^[a-f0-9]{64}$/u),
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
    text: z.string(),
    score: z.number().finite(),
  })).max(50).optional(),
};
export type FileReadResult = z.infer<z.ZodObject<typeof fileFields>>;

function validFileRead(value: FileReadResult) {
  if (value.sourceLength < value.totalChars || value.sourceLength > value.totalChars * 2) return false;
  const { mode, startOffset, endOffset, nextOffset, matches, text, sourceLength, truncated } = value;
  if (mode === 'summary' || mode === 'search') {
    if (startOffset !== undefined || endOffset !== undefined || nextOffset !== undefined || !truncated) return false;
    if (mode === 'summary') return matches === undefined && text.length > 0;
    return matches !== undefined && matches.every(hit => hit.endOffset <= sourceLength &&
      hit.endOffset - hit.startOffset === hit.text.length) &&
      text === matches.map(hit => '[' + hit.startOffset + ', ' + hit.endOffset + ')\n' + hit.text).join('\n\n');
  }
  return matches === undefined && startOffset !== undefined && endOffset !== undefined &&
    startOffset < endOffset && endOffset <= sourceLength && endOffset - startOffset === text.length &&
    nextOffset !== undefined && (nextOffset === null || nextOffset === endOffset && nextOffset < sourceLength) &&
    truncated === (startOffset > 0 || endOffset < sourceLength);
}

export const fileReadResultSchema = z.object(fileFields).refine(validFileRead);

// Other asset kinds and media transcripts use the established prefix contract.
const legacyFields = {
  ...textFields,
  mode: z.undefined().optional(),
  documentVersion: z.undefined().optional(),
};
const readyDocument = attachmentReceiptSchema.extend({ kind: z.literal('document'), state: z.literal('ready') });
const attachmentReadSchema = z.union([
  attachmentReceiptSchema.extend({ kind: z.literal('image'), state: z.literal('ready'), url: z.string().url() }),
  readyDocument.extend(fileFields).refine(validFileRead),
  readyDocument.extend(legacyFields).refine(completePrefix),
]);
const assetIdentity = z.object({
  contentAssetId: z.string().uuid(), title: z.string(), partRevisionId: z.string().uuid(),
});
const assetReadSchema = z.union([
  assetIdentity.extend(fileFields).refine(validFileRead),
  assetIdentity.extend({
    ...legacyFields,
    modelContent: z.array(modelContentPart).min(1).max(2001)
      .refine(parts => parts.some(part => part.type === 'image')).optional(),
  }).refine(completePrefix),
]);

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

  read(input: MessageRef & { resourceId: string } & Partial<VersionedFileSelection>, signal?: AbortSignal) {
    return this.http.post('/internal/v1/chat/attachments/read', input, attachmentReadSchema, { identity: this.identity, signal });
  }

  readAsset(contentAssetId: string, signal?: AbortSignal, selection?: VersionedFileSelection) {
    return this.http.post('/internal/v1/content-assets/read', { contentAssetId, ...selection }, assetReadSchema, { identity: this.identity, signal });
  }
}
