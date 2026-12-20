import { z } from 'zod';
import type { Agent } from '@mastra/core/agent';
import type { Middleware } from '@mastra/core/server';
import type { RequestContext } from '@mastra/core/request-context';
import { chatExecution } from '../../auth/chat-execution.js';
import { getTrustedIdentity } from '../../auth/mastra-auth.js';
import { trustedIdentityHeaders } from '../../auth/trusted-identity.js';
import { attachmentPointerSchema } from '../../server/chat-attachment-client.js';
import { agentTurnRef, agentTurnStatusSchema, ChatAgentTurnClient, submitAgentTurnSchema } from '../../server/chat-agent-turn-client.js';
import { isHuoxDelegationThread } from '../memory/conversation-memory.ts';
import { attachmentError } from './chat-attachments.ts';

const uuid=z.string().uuid();
const dispatchEnvelope=z.object({
  runId:uuid,
  memory:z.object({thread:uuid}),
  messages:z.array(z.object({id:uuid,role:z.literal('user'),
    parts:z.array(z.object({type:z.literal('text'),text:z.string()})).length(1),
    metadata:z.object({attachments:z.array(attachmentPointerSchema).min(1).max(9),
      assetReference:z.object({contentAssetId:uuid,sourceMessageId:uuid.optional()}).optional()}),
  })).length(1),
});
const nativeEnvelope=z.object({runId:uuid,memory:z.object({thread:uuid}),
  messages:z.array(z.object({id:uuid,role:z.literal('user')})).length(1)});
const invalid=()=>Response.json({error:{code:'CHAT_AGENT_TURN_INVALID'}},{status:400});
const jsonError=(code:string,status:number)=>Response.json({error:{code}},{status});

// This versioned ingress is deliberately outside Mastra execution. It forwards
// only a ready worker dispatch to the existing native route on this same Pod.
// Pods from before the handoff change have no dispatch endpoint.
async function forwardNative(body:unknown,headers:Headers,signal:AbortSignal) {
  const port=Number(process.env.PORT??4111);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('AGENT_PORT_INVALID');
  const response=await fetch(`http://127.0.0.1:${port}/api/agents/huox/stream`,{
    method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal,
  });
  const responseHeaders=new Headers();
  for(const name of ['content-type','cache-control','retry-after','x-accel-buffering']) {
    const value=response.headers.get(name);
    if(value)responseHeaders.set(name,value);
  }
  return new Response(response.body,{status:response.status,headers:responseHeaders});
}

export function createChatAgentTurnMiddleware(agent:Pick<Agent,'getMemory'>,forward=forwardNative):Middleware {
  return async(context,next)=>{
    if(context.req.method!=='POST')return next();
    const path=context.req.path;
    const dispatch=path==='/api/chat/agent-turns/dispatch';
    const native=path==='/api/agents/huox/stream';
    const action=path==='/api/chat/agent-turns/submit'?'submit':path==='/api/chat/agent-turns/status'?'status':
      path==='/api/chat/agent-turns/cancel'?'cancel':undefined;
    if(!native&&!dispatch&&!action)return next();
    const requestContext=context.get('requestContext') as RequestContext;
    const identity=getTrustedIdentity(requestContext);
    const signal=context.req.raw.signal;
    const body:unknown=await context.req.raw.clone().json().catch(()=>null);
    const client=new ChatAgentTurnClient(identity);
    try {
      if(action==='submit') {
        const input=submitAgentTurnSchema.safeParse(body);
        if(!input.success)return invalid();
        const {threadId}=input.data;
        if(isHuoxDelegationThread(threadId))return jsonError('CHAT_THREAD_NOT_FOUND',404);
        const memory=await agent.getMemory({requestContext});
        const thread=await memory?.getThreadById({threadId});
        if(!memory || thread&&(thread.resourceId!==identity.userId||
          thread.metadata?.agentId&&thread.metadata.agentId!=='huox'))return jsonError('CHAT_THREAD_NOT_FOUND',404);
        return Response.json(await client.submit(input.data,signal),{status:202});
      }
      if(action==='status') {
        const input=agentTurnStatusSchema.safeParse(body);
        return input.success?Response.json(await client.status(input.data,signal)):invalid();
      }
      if(action==='cancel') {
        const input=agentTurnRef.safeParse(body);
        return input.success?Response.json(await client.cancel(input.data,signal)):invalid();
      }
      const token=uuid.safeParse(context.req.raw.headers.get('x-huahuo-chat-dispatch'));
      const parsed=dispatchEnvelope.safeParse(body);
      if(dispatch) {
        if(!token.success||!parsed.success||parsed.data.messages[0]!.id!==parsed.data.runId)return invalid();
        const headers=new Headers({...trustedIdentityHeaders(identity),'content-type':'application/json',
          accept:'text/event-stream','x-huahuo-chat-dispatch':token.data});
        return await forward(body,headers,signal);
      }
      if(context.req.raw.headers.has('x-huahuo-chat-dispatch')) {
        if(!token.success||!parsed.success||parsed.data.messages[0]!.id!==parsed.data.runId)return invalid();
        const {thread}=parsed.data.memory;
        const runId=parsed.data.runId;
        const message=parsed.data.messages[0]!;
        await client.claim({threadId:thread,runId,dispatchId:token.data,
          request:{prompt:message.parts[0]!.text,...message.metadata}},signal);
        return chatExecution.run({userId:identity.userId,sessionId:identity.sessionId,runId,dispatchId:token.data},next);
      }
      // Guard replays of an already admitted ID while keeping existing native
      // text and ready-attachment clients on their original route.
      const direct=nativeEnvelope.safeParse(body);
      if(direct.success&&direct.data.messages[0]!.id===direct.data.runId)
        await client.claim({threadId:direct.data.memory.thread,runId:direct.data.runId},signal);
      return next();
    } catch(error) {return attachmentError(error);}
  };
}
