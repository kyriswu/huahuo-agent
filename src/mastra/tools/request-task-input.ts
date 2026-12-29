import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

export const taskInputRequest = z.object({
  task: z.string().trim().min(1).max(1200),
  outputLanguage: z.string().trim().min(1).max(64).nullable().optional().describe('用户明确指定的交付语言，未指定填 null。'),
});

export const requestTaskInput = createTool({
  id: 'requestTaskInput',
  description: '需要用户在下一条提供材料或回答才能开始工作时使用。task 写成收到输入后可立即执行的一条指令，包含操作、交付语言与格式。随后向用户索取缺少的输入。已收到可用的输入时直接交付。',
  inputSchema: taskInputRequest.required({ outputLanguage: true }),
  execute: async input => input,
});
