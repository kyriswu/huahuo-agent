import { randomUUID } from 'node:crypto';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { fileReadSelectionSchema } from '../../server/chat-attachment-client.js';
import { attachmentHandoffKey, chatMaterialTurn, type MaterialRead } from '../chat-attachment-turn.ts';

export const readChatMaterials = createTool({
  id: 'read-chat-materials',
  description: 'Read authorized materials by intent. Reuse existing evidence. For specific facts, themes or creative inspiration, start with search using short terms in the document language. Summary includes all chapter excerpts and may be long (summaryChars); use it for a document-wide overview or chapter list. Range reads a specific UTF-16 [startOffset, endOffset) passage. Full is for complete reading (continue via nextOffset). Choose labels; full and range require one document. Stop when evidence is sufficient.',
  inputSchema: fileReadSelectionSchema.extend({ labels: z.array(z.string().min(1).max(20)).min(1).max(10).optional() }).strict(),
  execute: async ({ labels, ...selection }, context) => {
    const turn = chatMaterialTurn.getStore();
    if (!turn) throw new Error('CHAT_MATERIAL_REFERENCE_REQUIRED');
    const chosen = context?.requestContext?.get(attachmentHandoffKey);
    const allowed = context?.agent?.agentId === 'huox' ? turn.documents
      : Array.isArray(chosen) ? turn.documents.filter(document => chosen.includes(document.label)) : [];
    const documents = labels ? allowed.filter(document => labels.includes(document.label)) : allowed;
    if (!documents.length || labels?.some(label => !documents.some(document => document.label === label)))
      throw new Error('CHAT_MATERIAL_REFERENCE_REQUIRED');

    const { mode, startOffset, endOffset, query, limit } = selection;
    if ((mode === 'full' || mode === 'range') && documents.length !== 1)
      throw new Error('CHAT_MATERIAL_SELECT_ONE_FILE');
    if (mode === 'range' ? startOffset === undefined || endOffset === undefined || startOffset >= endOffset
      : endOffset !== undefined || (mode !== 'full' && startOffset !== undefined))
      throw new Error('FILE_DOCUMENT_RANGE_INVALID');
    if (mode === 'search' ? !query : query !== undefined || limit !== undefined)
      throw new Error('FILE_DOCUMENT_QUERY_INVALID');

    const materials: MaterialRead[] = await Promise.all(documents.map(async reference => {
      const document = 'resolve' in reference ? await reference.resolve() : reference;
      const { label, title, contentAssetId } = document;
      if (mode === 'summary') return { label, title, contentAssetId, text: document.text, file: document.file,
        image: document.image, truncated: document.truncated };
      if (!document.read) throw new Error('FILE_DOCUMENT_READ_UNSUPPORTED');
      const file = await document.read(selection, context?.abortSignal);
      return { label, title, contentAssetId, text: file.text, file };
    }));
    const receiptId = randomUUID();
    (turn.reads ??= new Map()).set(receiptId, materials);
    return {
      receiptId,
      materials: materials.map(({ label, title, contentAssetId }) => ({ label, title, contentAssetId })),
    };
  },
});
