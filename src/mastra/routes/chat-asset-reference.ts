import type { Agent, MastraDBMessage } from '@mastra/core/agent';
import { MASTRA_THREAD_ID_KEY, type RequestContext } from '@mastra/core/request-context';
import type { Middleware } from '@mastra/core/server';
import { z } from 'zod';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { attachmentPointerSchema, ChatAttachmentClient, fileReadResultSchema,
  type FileReadResult, type VersionedFileSelection } from '../../server/chat-attachment-client.js';
import { ServerRequestError } from '../../server/http-client.js';
import { chatAssetReferenceSchema, sourcesInReply } from '../chat-asset-sources.ts';
import { chatMaterialTurn, type ChatDocument, type ChatMaterialTurn } from '../chat-attachment-turn.ts';
import { attachmentError } from './chat-attachments.ts';
import { recentDelegationTurn, selectedSpecialist, userMessageText } from '../agents/huox-routing.ts';

const pointersSchema = z.array(attachmentPointerSchema.strip()).min(1).max(9);
const historyAssetSchema = chatAssetReferenceSchema.strip();
const uuid = z.string().uuid();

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

const libraryWords = /全库|整个资产库|所有资产|其他资产|across (?:all|the library)/iu;

function belongs(source: MastraDBMessage | undefined, threadId: string, userId: string): source is MastraDBMessage {
  return source?.threadId === threadId && source.resourceId === userId;
}

function historyAttachments(message: MastraDBMessage) {
  const parsed = pointersSchema.safeParse(message.content.metadata?.attachments);
  return parsed.success ? parsed.data : [];
}

type Memory = NonNullable<Awaited<ReturnType<Agent['getMemory']>>>;

function privateInquirySource(message: MastraDBMessage) {
  return message.content.metadata?.materialPrivateInquiry === true ||
    selectedSpecialist(userMessageText(message)) === 'agent-personal-inquiry';
}

async function inheritedMessage(memory: Memory, threadId: string, userId: string) {
  const { messages } = await memory.recall({
    resourceId: userId, threadId, perPage: 20, includeTotal: false, orderBy: { field: 'createdAt', direction: 'DESC' },
  });
  const history = messages.filter(message => belongs(message, threadId, userId))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const inquirySources = new Set<string>();
  let inquiry = false;
  for (const message of history) {
    if (message.role === 'assistant') inquiry ||= recentDelegationTurn([message]).calls.has('agent-personal-inquiry');
    if (message.role !== 'user') continue;
    if (inquiry || privateInquirySource(message)) inquirySources.add(message.id);
    inquiry = false;
  }
  for (const message of history) {
    if (message.role !== 'user') continue;
    if (libraryWords.test(userMessageText(message))) break;
    if (historyAttachments(message).length || historyAssetSchema.safeParse(message.content.metadata?.assetReference).success) {
      return { message, privateInquiry: inquirySources.has(message.id) };
    }
    const sourceId = uuid.safeParse(message.content.metadata?.materialSourceMessageId);
    if (sourceId.success) {
      const storage = await memory.storage.getStore('memory');
      const [source] = (await storage?.listMessagesById({ messageIds: [sourceId.data] }))?.messages ?? [];
      if (source?.role === 'user' && belongs(source, threadId, userId)) {
        return { message: source, privateInquiry: inquirySources.has(message.id) || inquirySources.has(source.id)
          || privateInquirySource(source) };
      }
    }
  }
}

function canSkipUnavailable(error: unknown) {
  return error instanceof ServerRequestError && [404, 409, 410].includes(error.status ?? 0);
}

function documentReader(initial: FileReadResult, signal: AbortSignal,
  request: (selection: VersionedFileSelection, signal: AbortSignal) => Promise<unknown>): Pick<ChatDocument, 'file' | 'read'> {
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
    if (!explicit && libraryWords.test(userText)) return next();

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

    let asset = parsedAsset.success ? parsedAsset.data : undefined;
    let pointers = parsedFiles.success ? parsedFiles.data : [];
    let sourceMessage: MastraDBMessage | undefined;
    let privateInquiry = false;
    if (!explicit && thread) {
      const source = await inheritedMessage(memory, threadId, userId);
      if (!source) return next();
      sourceMessage = source.message;
      privateInquiry = source.privateInquiry;
      const selected = selectedSpecialist(userText);
      // A new explicit capability does not implicitly select earlier private inquiry material.
      if (privateInquiry && selected && selected !== 'agent-personal-inquiry') return next();
      const inherited = historyAssetSchema.safeParse(sourceMessage.content.metadata?.assetReference);
      if (inherited.success) asset = inherited.data;
      pointers = historyAttachments(sourceMessage);
    }
    if (!asset && !pointers.length) return next();

    if (explicit) {
      const sourceIds = [...new Set([
        ...(asset?.sourceMessageId ? [asset.sourceMessageId] : []),
        ...pointers.flatMap(item => item.sourceMessageId ? [item.sourceMessageId] : []),
      ])];
      const storage = sourceIds.length ? await memory.storage.getStore('memory') : undefined;
      const sources = (await storage?.listMessagesById({ messageIds: sourceIds }))?.messages ?? [];
      if (asset?.sourceMessageId) {
        const origin = sources.find(message => message.id === asset?.sourceMessageId);
        if (!belongs(origin, threadId, userId) || !sourcesInReply(origin).some(hit => hit.documentKey === asset?.contentAssetId))
          return Response.json({ error: { code: 'CHAT_ASSET_REFERENCE_NOT_FOUND' } }, { status: 404 });
      }
      if (pointers.some(pointer => {
        if (!pointer.sourceMessageId) return false;
        const origin = sources.find(message => message.id === pointer.sourceMessageId);
        return !belongs(origin, threadId, userId) || origin.role !== 'user'
          || !historyAttachments(origin).some(item => item.resourceId === pointer.resourceId);
      })) return Response.json({ error: { code: 'CHAT_ATTACHMENT_NOT_FOUND' } }, { status: 404 });
    }

    const client = new ChatAttachmentClient(identity);
    const signal = context.req.raw.signal;
    const turn: ChatMaterialTurn = {
      messageId: message.id, userText, inherited: !explicit, materialSourceMessageId: sourceMessage?.id,
      privateInquiry,
      documents: [], images: [],
    };
    try {
      if (asset) {
        try {
          const result = await client.readAsset(asset.contentAssetId, signal);
          if (result.contentAssetId !== asset.contentAssetId) throw new Error('CONTENT_ASSET_REFERENCE_INVALID');
          const contentAssetId = result.contentAssetId;
          turn.documents.push({ label: '资产', title: result.title, text: result.text, contentAssetId,
            ...(result.documentVersion && documentReader(result, signal, async (selection, readSignal) => {
              const read = await client.readAsset(contentAssetId, readSignal, selection);
              if (read.contentAssetId !== contentAssetId) throw new Error('CONTENT_ASSET_REFERENCE_INVALID');
              return read;
            })),
          });
          if (explicit) turn.assetReference = { ...asset, title: result.title };
        } catch (error) {
          if (explicit || !canSkipUnavailable(error)) throw error;
        }
      }
      if (pointers.length) {
        const messageId = sourceMessage?.id ?? message.id!;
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
        const items = await Promise.all(pointers.map(async (pointer, index) => {
          const receipt = turn.attachments?.[index];
          if (receipt?.kind === 'image' && receipt.url) return receipt as typeof receipt & {kind: 'image'; url: string};
          try {
            return await client.read({ ...refs, resourceId: pointer.resourceId }, signal);
          } catch (error) {
            if (explicit || !canSkipUnavailable(error)) throw error;
          }
        }));
        for (const [index, item] of items.entries()) {
          if (!item) continue;
          if (item.resourceId !== pointers[index]?.resourceId) throw new Error('CHAT_ATTACHMENT_INVALID');
          const label = '附件' + (index + 1);
          if (item.kind === 'image' && item.url) {
            turn.images.push({ label, title: item.fileName, url: new URL(item.url), mediaType: item.mimeType });
          } else if ('text' in item) {
            const resourceId = item.resourceId;
            turn.documents.push({ label, title: item.fileName, text: item.text,
              ...(item.documentVersion && documentReader(item, signal, async (selection, readSignal) => {
                const read = await client.read({ ...refs, resourceId, ...selection }, readSignal);
                if (read.resourceId !== resourceId || read.kind !== 'document') throw new Error('CHAT_ATTACHMENT_INVALID');
                return read;
              })),
            });
          }
        }
      }
    } catch (error) {
      return attachmentError(error);
    }
    return turn.documents.length || turn.images.length ? chatMaterialTurn.run(turn, next) : next();
  };
}
