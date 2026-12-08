import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { getTrustedIdentity } from '../../auth/mastra-auth.ts';
import { deepPositioningWorkingMemorySchema, positioningReportSections } from '../memory/positioning-schema.ts';

const outputSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('not_ready') }),
  z.object({
    status: z.literal('ready'),
    dimension: z.literal('deep_positioning'),
    sourceThreadId: z.string(),
    markdown: z.string(),
  }),
]);

export const preparePositioningReport = createTool({
  id: 'preparePositioningReport',
  description: 'Prepare the user-confirmed final deep positioning report from this consultation thread for business delivery. Call after saving the adopted final blueprint and all thirteen sections. A ready result contains Markdown for delivery and does not indicate a business database write.',
  inputSchema: z.object({}).strict(),
  outputSchema,
  execute: async (_input, context): Promise<z.infer<typeof outputSchema>> => {
    const { userId } = getTrustedIdentity(context.requestContext);
    const { agentId, threadId, resourceId } = context.agent ?? {};
    if (agentId !== 'deep-positioning' || !threadId || userId !== resourceId) {
      throw new Error('POSITIONING_THREAD_REQUIRED');
    }

    const memory = await context.mastra?.getAgentById(agentId).getMemory({ requestContext: context.requestContext });
    const thread = await memory?.getThreadById({ threadId });
    if (!memory || thread?.resourceId !== userId) throw new Error('POSITIONING_THREAD_REQUIRED');
    context.abortSignal?.throwIfAborted();

    const stored = await memory.getWorkingMemory({ threadId, resourceId: userId });
    let parsed: ReturnType<typeof deepPositioningWorkingMemorySchema.safeParse>;
    try {
      parsed = deepPositioningWorkingMemorySchema.safeParse(JSON.parse(stored ?? '{}'));
    } catch {
      return { status: 'not_ready' };
    }
    if (!parsed.success) return { status: 'not_ready' };
    const { positioningReport: report, positioningConsultation: consultation } = parsed.data;
    if (report?.stage !== 'final' || report.adoptionStatus !== 'adopted'
      || consultation?.mode !== 'deep' || consultation.currentSubjectId !== 'final_blueprint'
      || consultation.subjectStatus !== 'accepted_for_now') return { status: 'not_ready' };

    const sections: string[] = [];
    for (const [index, { key, title }] of positioningReportSections.entries()) {
      const body = report[key]?.trim();
      if (!body) return { status: 'not_ready' };
      sections.push(`## ${index + 1}. ${title}\n\n${body}`);
    }
    if (report.sources?.length) sections.push(`## 附录：来源\n\n${report.sources.map(source => `- ${source}`).join('\n')}`);
    const markdown = ['# 我的账号定位报告', '> 阶段：最终定位总报告。采用状态：已采用。', ...sections].join('\n\n') + '\n';
    context.abortSignal?.throwIfAborted();
    return { status: 'ready', dimension: 'deep_positioning', sourceThreadId: threadId, markdown };
  },
});
