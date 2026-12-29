import type { Agent, MastraDBMessage } from '@mastra/core/agent';
import { MASTRA_THREAD_ID_KEY, type RequestContext } from '@mastra/core/request-context';
import type { Middleware } from '@mastra/core/server';
import { z } from 'zod';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { attachmentPointerSchema, ChatAttachmentClient, fileReadResultSchema,
  type FileReadResult, type VersionedFileSelection } from '../../server/chat-attachment-client.js';
import { chatAssetReferenceSchema, sourcesInReply } from '../chat-asset-sources.ts';
import { chatMaterialTurn, type ChatDocument, type ChatMaterialTurn, type LoadedDocument } from '../chat-attachment-turn.ts';
import { attachmentError } from './chat-attachments.ts';
import { materialLabelsIn, recentDelegationTurn, isShortContinuation, selectedSpecialist, userMessageText } from '../agents/huox-routing.ts';
import { asksRecordingStatus, recordingToolName } from '../tools/recording-status.js';

const pointersSchema = z.array(attachmentPointerSchema.strip()).min(1).max(9);
const uuid = z.string().uuid();
const documentVersion = z.string().regex(/^[a-f0-9]{64}$/u).optional();
const historyAssetSchema = chatAssetReferenceSchema.extend({
  title: z.string().optional(), documentVersion, partRevisionId: uuid.optional(),
}).strip();
const historyAttachmentsSchema = z.array(attachmentPointerSchema.extend({
  fileName: z.string().optional(), kind: z.enum(['image', 'document']).optional(), documentVersion,
}).strip());

const messagesSchema = z.object({
  runId: z.string().optional(),
  messages: z.array(z.object({
    id: z.string().optional(),
    role: z.literal('user'),
    content: z.string().optional(),
    parts: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    metadata: z.object({ assetReference: z.unknown().optional(), attachments: z.unknown().optional() }).optional(),
  })).nonempty(),
  memory: z.object({ thread: z.union([z.string(), z.object({ id: z.string() })]) }),
});

function belongs(source: MastraDBMessage | undefined, threadId: string, userId: string): source is MastraDBMessage {
  return source?.threadId === threadId && source.resourceId === userId;
}

function historyAttachments(message: MastraDBMessage) {
  const parsed = historyAttachmentsSchema.safeParse(message.content.metadata?.attachments);
  return parsed.success ? parsed.data : [];
}

type Memory = NonNullable<Awaited<ReturnType<Agent['getMemory']>>>;

function privateInquirySource(message: MastraDBMessage) {
  return message.content.metadata?.materialPrivateInquiry === true ||
    selectedSpecialist(userMessageText(message)) === 'agent-personal-inquiry';
}

type MaterialSource = {
  messageId: string;
  sourceTurn?: number;
  asset?: z.infer<typeof historyAssetSchema>;
  pointers: z.infer<typeof historyAttachmentsSchema>;
  privateInquiry: boolean;
};

async function inheritedSources(memory: Memory, threadId: string, userId: string, userText: string) {
  const { messages } = await memory.recall({
    resourceId: userId, threadId, perPage: false, includeTotal: false, orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  const history = messages.filter(message => belongs(message, threadId, userId))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const sources: MaterialSource[] = [];
  let sourceTurn = 0;
  let previousSourceId: string | undefined;
  let previousQuery = false;
  let previousInquiry = false;
  for (const message of history) {
    if (message.role === 'user') {
      sourceTurn++;
      const sourceId = message.content.metadata?.materialSourceMessageId;
      previousSourceId = typeof sourceId === 'string' ? sourceId : message.id;
      previousInquiry = false;
      previousQuery = false;
      const asset = historyAssetSchema.safeParse(message.content.metadata?.assetReference);
      const pointers = historyAttachments(message);
      if (asset.success || pointers.length) {
        sources.push({ messageId: message.id, sourceTurn, asset: asset.data, pointers, privateInquiry: privateInquirySource(message) });
      }
    } else if (message.role === 'assistant') {
      const prompts = recentDelegationTurn([message]).calls.get('agent-personal-inquiry');
      if (prompts) {
        previousInquiry = true;
        const labels = prompts.flatMap(materialLabelsIn);
        // A later inquiry can refer to an older source, or to none at all.
        // Never transfer that scope to the most recent unrelated upload.
        for (const source of sources) {
          if (source.sourceTurn === sourceTurn || labels.some(label => label.startsWith('第' + source.sourceTurn + '轮')
            || (!label.startsWith('第') && source === sources.at(-1)))) source.privateInquiry = true;
        }
      }
      previousQuery ||= message.content.parts.some(part => part.type === 'tool-invocation'
        && part.toolInvocation.toolName === recordingToolName && part.toolInvocation.state === 'result');
    }
  }
  // A private handoff never puts those pointers in a shared material catalog.
  const latest = sources.at(-1);
  const selected = selectedSpecialist(userText);
  const inquiry = selected === 'agent-personal-inquiry' || (!selected && previousInquiry && isShortContinuation(userText));
  const visible = latest?.privateInquiry && inquiry ? [latest] : sources.filter(source => !source.privateInquiry);
  return { sources: visible, previousQuery: previousQuery && previousSourceId === visible.at(-1)?.messageId };
}

// A manifest can be shared by parallel reads of this one resource during this turn only.
function onDemand(load: () => Promise<LoadedDocument>) {
  let current: Promise<LoadedDocument> | undefined;
  return () => current ??= load();
}

function documentReader(initial: FileReadResult, signal: AbortSignal,
  request: (selection: VersionedFileSelection, signal: AbortSignal) => Promise<unknown>): Pick<LoadedDocument, 'file' | 'read'> {
  const file = fileReadResultSchema.parse(initial);
  if (file.mode !== 'summary') throw new Error('FILE_DOCUMENT_READ_INVALID');
  return {
    file,
    read: async (selection, toolSignal) => {
      const combined = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
      const value = fileReadResultSchema.parse(await request({ ...selection, documentVersion: file.documentVersion }, combined));
      if (value.documentId !== file.documentId || value.documentVersion !== file.documentVersion ||
          value.sourceLength !== file.sourceLength || value.mode !== selection.mode)
        throw new Error('FILE_DOCUMENT_VERSION_CHANGED');
      if (selection.mode === 'range' || selection.mode === 'full') {
        const requestedEnd = selection.endOffset ?? file.sourceLength;
        if (value.startOffset !== (selection.startOffset ?? 0) || value.endOffset === undefined ||
            value.endOffset > requestedEnd || value.nextOffset !== (value.endOffset < requestedEnd ? value.endOffset : null))
          throw new Error('FILE_DOCUMENT_READ_INVALID');
      }
      return value;
    },
  };
}

export function createChatAssetReferenceMiddleware(agent: Pick<Agent, 'getMemory'>): Middleware {
  return async (context, next) => {
    if (context.req.method !== 'POST' || context.req.path !== '/api/agents/huox/stream') return next();
    const body = messagesSchema.safeParse(await context.req.raw.clone().json().catch(() => null));
    if (!body.success) return next();
    const message = body.data.messages.at(-1)!;
    const userText = message.content ?? message.parts?.map(part => part.type === 'text' ? part.text ?? '' : '').join('') ?? '';
    const assetPointer = message.metadata?.assetReference;
    const attachmentPointers = message.metadata?.attachments;
    const explicit = assetPointer !== undefined || attachmentPointers !== undefined;

    const requestContext = context.get('requestContext') as RequestContext;
    const identity = getTrustedIdentity(requestContext);
    const { userId } = identity;
    const rawThread = body.data.memory.thread;
    const threadId = (requestContext.get(MASTRA_THREAD_ID_KEY) as string | undefined)
      ?? (typeof rawThread === 'string' ? rawThread : rawThread.id);
    const parsedAsset = chatAssetReferenceSchema.safeParse(assetPointer);
    const parsedFiles = pointersSchema.safeParse(attachmentPointers);
    if (assetPointer !== undefined && !parsedAsset.success)
      return Response.json({ error: { code: 'CHAT_ASSET_REFERENCE_INVALID' } }, { status: 400 });
    if (attachmentPointers !== undefined && (!parsedFiles.success || message.id !== body.data.runId
      || !uuid.safeParse(message.id).success || !uuid.safeParse(threadId).success))
      return Response.json({ error: { code: 'CHAT_ATTACHMENT_INVALID' } }, { status: 400 });
    if (explicit && (body.data.messages.length !== 1 || !message.id))
      return Response.json({ error: { code: 'CHAT_MATERIAL_REFERENCE_INVALID' } }, { status: 400 });

    const memory = await agent.getMemory({ requestContext });
    const thread = await memory?.getThreadById({ threadId });
    if (!memory || (thread && (thread.resourceId !== userId || (thread.metadata?.agentId && thread.metadata.agentId !== 'huox')))) {
      if (!explicit) return next();
      const code = parsedFiles.success ? 'CHAT_ATTACHMENT_NOT_FOUND' : 'CHAT_ASSET_REFERENCE_NOT_FOUND';
      return Response.json({ error: { code } }, { status: 404 });
    }

    const asset = parsedAsset.data;
    const pointers = parsedFiles.data ?? [];
    const { sources, previousQuery } = !explicit && thread
      ? await inheritedSources(memory, threadId, userId, userText)
      : { sources: explicit ? [{ messageId: message.id!, asset, pointers, privateInquiry: false }] : [], previousQuery: false };
    const latest: MaterialSource | undefined = sources.at(-1);
    if (!latest) return next();
    const selected = selectedSpecialist(userText);
    const privateInquiry = latest.privateInquiry;
    if (privateInquiry && selected && selected !== 'agent-personal-inquiry') return next();

    if (explicit) {
      const sourceIds = [...new Set([
        ...(asset?.sourceMessageId ? [asset.sourceMessageId] : []),
        ...pointers.flatMap(item => item.sourceMessageId ? [item.sourceMessageId] : []),
      ])];
      const storage = sourceIds.length ? await memory.storage.getStore('memory') : undefined;
      const origins = (await storage?.listMessagesById({ messageIds: sourceIds }))?.messages ?? [];
      if (asset?.sourceMessageId) {
        const origin = origins.find(message => message.id === asset?.sourceMessageId);
        if (!belongs(origin, threadId, userId) || !sourcesInReply(origin).some(hit => hit.documentKey === asset?.contentAssetId))
          return Response.json({ error: { code: 'CHAT_ASSET_REFERENCE_NOT_FOUND' } }, { status: 404 });
      }
      if (pointers.some(pointer => {
        if (!pointer.sourceMessageId) return false;
        const origin = origins.find(message => message.id === pointer.sourceMessageId);
        return !belongs(origin, threadId, userId) || origin.role !== 'user'
          || !historyAttachments(origin).some(item => item.resourceId === pointer.resourceId);
      })) return Response.json({ error: { code: 'CHAT_ATTACHMENT_NOT_FOUND' } }, { status: 404 });
    }

    const client = new ChatAttachmentClient(identity);
    const signal = context.req.raw.signal;
    const turn: ChatMaterialTurn = {
      messageId: message.id, userText, inherited: !explicit, privateInquiry,
      ...(!explicit && { materialSourceMessageId: latest.messageId,
        sourceTurn: sources.length === 1 ? latest.sourceTurn : undefined }),
      documents: [], images: [],
    };
    // Status is available before transcription. Never guess which of several
    // assets to query, or load the body to establish whether it is ready.
    if (latest.asset && !latest.pointers.length && !privateInquiry
        && (previousQuery || sources.every(source => source.asset?.contentAssetId === latest.asset?.contentAssetId))
        && asksRecordingStatus(userText, { continuedRecording: previousQuery })) {
      turn.recording = { contentAssetId: latest.asset.contentAssetId, userId };
      if (explicit) turn.assetReference = asset;
      return chatMaterialTurn.run(turn, next);
    }
    async function addSource({ messageId, sourceTurn, asset, pointers }: MaterialSource) {
      const prefix = sources.length > 1 ? '第' + sourceTurn + '轮' : '';
      if (asset) {
        const { contentAssetId, documentVersion, partRevisionId } = asset;
        const label = prefix + '资产';
        const resolve = onDemand(async () => {
          const result = await client.readAsset(contentAssetId, signal);
          if (result.contentAssetId !== contentAssetId) throw new Error('CONTENT_ASSET_REFERENCE_INVALID');
          if ((documentVersion && documentVersion !== result.documentVersion) ||
              (partRevisionId && partRevisionId !== result.partRevisionId)) throw new Error('FILE_DOCUMENT_VERSION_CHANGED');
          if (explicit) turn.assetReference = { ...asset, contentAssetId, title: result.title,
            documentVersion: result.documentVersion, partRevisionId: result.partRevisionId };
          return { label, title: result.title, text: result.text, truncated: result.truncated, contentAssetId,
            ...('modelContent' in result && { modelContent: result.modelContent }),
            ...(result.documentVersion && documentReader(result, signal, async (selection, readSignal) => {
              const read = await client.readAsset(contentAssetId, readSignal, selection);
              if (read.contentAssetId !== contentAssetId) throw new Error('CONTENT_ASSET_REFERENCE_INVALID');
              if (read.partRevisionId !== result.partRevisionId) throw new Error('FILE_DOCUMENT_VERSION_CHANGED');
              return read;
            })),
          };
        });
        turn.documents.push(explicit ? await resolve() : { label, contentAssetId, title: asset.title ?? label,
          kind: documentVersion ? 'document' : 'text', resolve });
      }
      if (pointers.length) {
        const refs = { threadId, messageId };
        if (explicit) {
          const committed = await client.commit({ ...refs, attachments: pointers }, signal);
          if (committed.attachments.length !== pointers.length) throw new Error('CHAT_ATTACHMENT_INVALID');
          turn.attachments = committed.attachments.map((receipt, index) => {
            const pointer = pointers[index]!;
            if (receipt.resourceId !== pointer.resourceId || receipt.state !== 'ready') throw new Error('CHAT_ATTACHMENT_INVALID');
            return { ...receipt, sourceMessageId: pointer.sourceMessageId };
          });
        }
        const items = await Promise.all(pointers.map(async (pointer, index): Promise<ChatDocument> => {
          const { resourceId, documentVersion } = pointer;
          const receipt = turn.attachments?.[index];
          const label = prefix + '附件' + (index + 1);
          const resolve = onDemand(async () => {
            const item = receipt?.kind === 'image' && receipt.url ? receipt
              : await client.read({ ...refs, resourceId }, signal);
            if (item.resourceId !== resourceId || (pointer.kind && pointer.kind !== item.kind))
              throw new Error('CHAT_ATTACHMENT_INVALID');
            const title = item.fileName;
            if (item.kind === 'image' && 'url' in item && item.url) {
              return { label, title, text: '已附原图。', image: { url: new URL(item.url), mediaType: item.mimeType } };
            }
            if (!('text' in item)) throw new Error('CHAT_ATTACHMENT_INVALID');
            if (documentVersion && item.documentVersion !== documentVersion) throw new Error('FILE_DOCUMENT_VERSION_CHANGED');
            if (receipt) receipt.documentVersion = item.documentVersion;
            return { label, title, text: item.text, truncated: item.truncated,
              ...(item.documentVersion && documentReader(item, signal, async (selection, readSignal) => {
                const read = await client.read({ ...refs, resourceId, ...selection }, readSignal);
                if (read.resourceId !== resourceId || read.kind !== 'document') throw new Error('CHAT_ATTACHMENT_INVALID');
                return read;
              })),
            };
          });
          return explicit ? resolve() : { label, title: pointer.fileName ?? label,
            kind: pointer.kind === 'image' ? 'image' : documentVersion ? 'document' : 'text', resolve };
        }));
        for (const item of items) {
          if ('image' in item && item.image) turn.images.push({ label: item.label, title: item.title, ...item.image });
          else turn.documents.push(item);
        }
      }
    }
    try {
      for (const source of sources) await addSource(source);
    } catch (error) {
      return attachmentError(error);
    }
    return turn.documents.length || turn.images.length ? chatMaterialTurn.run(turn, next) : next();
  };
}
