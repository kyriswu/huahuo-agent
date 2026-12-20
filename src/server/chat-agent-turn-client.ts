import { z } from 'zod';
import type { TrustedHuahuoIdentity } from '../auth/trusted-identity.js';
import { attachmentPointerSchema, attachmentReceiptSchema } from './chat-attachment-client.js';
import { ServerHttpClient } from './http-client.js';

const uuid=z.string().uuid();
const materialFields={
  prompt:z.string().min(1).max(100_000),
  attachments:z.array(attachmentPointerSchema).min(1).max(9),
  assetReference:z.object({contentAssetId:uuid,sourceMessageId:uuid.optional()}).strict().optional(),
};
export const agentTurnRef=z.object({threadId:uuid,runId:uuid}).strict();
export const submitAgentTurnSchema=agentTurnRef.extend(materialFields).strict();
export const agentTurnStatusSchema=agentTurnRef.extend({runId:uuid.optional()}).strict();
export const claimAgentTurnSchema=agentTurnRef.extend({
  dispatchId:uuid.optional(),request:z.object(materialFields).strict().optional(),
}).strict();
const statusReceipt=agentTurnRef.extend({
  ...materialFields,
  attachments:z.array(attachmentReceiptSchema.extend({sourceMessageId:uuid.optional()})),
  state:z.enum(['preparing','queued','generating','succeeded','failed','cancelled']),
  createdAt:z.string(),
  errorCode:z.string().nullable(),
});

export class ChatAgentTurnClient {
  constructor(private readonly identity:TrustedHuahuoIdentity,private readonly http=new ServerHttpClient()) {}
  submit(input:z.infer<typeof submitAgentTurnSchema>,signal?:AbortSignal) {
    return this.http.post('/internal/v1/chat/agent-turns/submit',input,statusReceipt,{identity:this.identity,signal});
  }
  status(input:z.infer<typeof agentTurnStatusSchema>,signal?:AbortSignal) {
    return this.http.post('/internal/v1/chat/agent-turns/status',input,statusReceipt,{identity:this.identity,signal});
  }
  claim(input:z.infer<typeof claimAgentTurnSchema>,signal?:AbortSignal) {
    return this.http.post('/internal/v1/chat/agent-turns/claim',input,z.object({accepted:z.literal(true)}),
      {identity:this.identity,signal});
  }
  cancel(input:z.infer<typeof agentTurnRef>,signal?:AbortSignal) {
    return this.http.post('/internal/v1/chat/agent-turns/cancel',input,z.object({cancelled:z.boolean(),finished:z.boolean()}),
      {identity:this.identity,signal});
  }
}
