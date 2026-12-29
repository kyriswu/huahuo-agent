import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

export const taskInputRequest = z.object({
  task: z.string().trim().min(1).max(1200),
  externalResources: z.boolean().optional().describe('履行已经约定的工作需要读取工具、委派或访问外部资料时填 true；仅需处理用户即将给出的文字时填 false。'),
  outputLanguage: z.string().trim().min(1).max(64).optional().describe('用户明确指定的交付语言，未指定则省略。'),
});

export const requestTaskInput = createTool({
  id: 'requestTaskInput',
  description: '需要用户在下一条提供材料或回答才能开始工作时使用。task 写成收到输入后可立即执行的一条指令，包含操作、交付语言与格式。随后向用户索取缺少的输入。已收到可用的输入时直接交付。',
  inputSchema: taskInputRequest,
  execute: async input => ({ ...input, externalResources: input.externalResources ?? false }),
});
