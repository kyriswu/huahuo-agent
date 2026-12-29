import { randomUUID } from 'node:crypto';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { fileReadSelectionSchema } from '../../server/chat-attachment-client.js';
import { attachmentHandoffKey, chatMaterialTurn, type MaterialRead } from '../chat-attachment-turn.ts';

export const readChatMaterials = createTool({
  id: 'read-chat-materials',
  description: '按资料清单的完整 labels 读取获准材料。跨轮时须明确指定清单中的标签，不能省略轮次。text、image 只能用 mode="summary" 取原文或原图。仅 document 支持 search、range、full，range 和 full 每次选一份文档，full 用 nextOffset 续读。',
  inputSchema: fileReadSelectionSchema.extend({ labels: z.array(z.string().min(1).max(20)).min(1).max(10).optional() }).strict(),
  execute: async ({ labels, ...selection }, context) => {
    const turn = chatMaterialTurn.getStore();
    if (!turn) throw new Error('CHAT_MATERIAL_REFERENCE_REQUIRED');
    const chosen = context?.requestContext?.get(attachmentHandoffKey);
    const parent = context?.agent?.agentId === 'huox';
    if (parent && turn.privateInquiry) throw new Error('CHAT_MATERIAL_REFERENCE_REQUIRED');
    const allowed = parent ? turn.documents
      : Array.isArray(chosen) ? turn.documents.filter(document => chosen.includes(document.label)) : [];
    if (!labels && allowed.length > 1 && turn.inherited && !turn.sourceTurn)
      throw new Error('CHAT_MATERIAL_SELECT_LABELS');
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
        image: document.image, modelContent: document.modelContent, truncated: document.truncated };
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
