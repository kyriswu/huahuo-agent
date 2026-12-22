import { z } from 'zod';

const id = z.string().min(1).max(255);
export const executionStatusSchema = z.enum(['running', 'completed', 'partial', 'failed', 'cancelled', 'suspended', 'incomplete']);
const fields = {
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  status: executionStatusSchema,
};
const consistent = (value: { startedAt: string; finishedAt: string | null; durationMs: number | null }) =>
  value.finishedAt === null ? value.durationMs === null :
    value.durationMs !== null && Date.parse(value.finishedAt) - Date.parse(value.startedAt) === value.durationMs;
export const turnTimingSchema = z.object({ runId: id, inputMessageId: id.nullable(), ...fields }).refine(consistent);
export const agentCallTimingSchema = z.object({ runId: id, toolCallId: id, agentId: id, ...fields }).refine(consistent);
export type ExecutionStatus = z.infer<typeof executionStatusSchema>;
export type TurnTiming = z.infer<typeof turnTimingSchema>;
export type AgentCallTiming = z.infer<typeof agentCallTimingSchema>;
