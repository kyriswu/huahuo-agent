import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { chatMaterialTurn } from '../chat-attachment-turn.ts';

export const readChatMaterials = createTool({
  id: 'read-chat-materials',
  description: 'Read the authorized documents selected for this message together. The model receives the available prefix of each document and its actual coverage.',
  inputSchema: z.object({}).strict(),
  execute: async () => {
    const turn = chatMaterialTurn.getStore();
    if (!turn) throw new Error('CHAT_MATERIAL_REFERENCE_REQUIRED');
    return {
      materials: turn.documents.map(({ label, title, totalChars, contentAssetId }) => ({ label, title, totalChars, contentAssetId })),
    };
  },
});
