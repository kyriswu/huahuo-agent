import type { Processor } from '@mastra/core/processors';
import { chatMaterialTurn, hydrateMaterialReads, materialPrompt } from '../chat-attachment-turn.ts';

export const huoxAssetScope = {
  id: 'huox-asset-scope',
  processInput({ messages }) {
    const turn = chatMaterialTurn.getStore();
    if (!turn) return messages;
    const incoming = turn.messageId ?? messages.filter(message => message.role === 'user').at(-1)?.id;
    const attachments = turn.attachments?.map(({ resourceId, fileName, mimeType, kind, sourceMessageId, pageCount, documentVersion }) => ({
      resourceId, fileName, mimeType, kind, sourceMessageId, pageCount, documentVersion,
    }));
    return messages.map(message => message.role === 'user' && message.id === incoming
      ? { ...message, content: { ...message.content, metadata: { ...message.content.metadata,
        ...(attachments && { attachments }),
        ...(turn.assetReference && { assetReference: turn.assetReference }),
        ...(turn.materialSourceMessageId && { materialSourceMessageId: turn.materialSourceMessageId }),
        ...(turn.privateInquiry && { materialPrivateInquiry: true }),
      } } }
      : message);
  },
  processLLMRequest({ prompt }) {
    const turn = chatMaterialTurn.getStore();
    if (!turn || turn.recording || turn.privateInquiry) return;
    const latestUser = prompt.map(message => message.role).lastIndexOf('user');
    if (latestUser < 0) return;
    const source = turn.sourceTurn ? '来自第' + turn.sourceTurn + '条用户消息'
      : '各标签标明用户消息轮次，读取和委派时使用清单中的完整标签';
    const context = turn.inherited
      ? '历史材料（' + source + '，仅在当前任务需要时读取）'
      : '本轮可用材料（用户本轮提供）';
    const hint = '\n[花火提供的资料说明] ' + context + '\n' + materialPrompt(turn.documents, turn.images);
    const enriched = prompt.map((message, index) => index === latestUser && message.role === 'user'
      ? { ...message, content: [...message.content,
        { type: 'text' as const, text: hint },
        ...turn.images.map(image => ({ type: 'file' as const, data: image.url, mediaType: image.mediaType })),
      ] }
      : message);
    return { prompt: hydrateMaterialReads(enriched, turn) };
  },
} satisfies Processor;
