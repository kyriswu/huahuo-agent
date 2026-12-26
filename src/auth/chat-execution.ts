import { AsyncLocalStorage } from 'node:async_hooks';

/** The execution token is supplied by the Server worker and admitted once by
 * the Server before a native HuoX stream begins. It never enters model memory. */
export const chatExecution = new AsyncLocalStorage<{
  userId:string;sessionId:string;runId:string;dispatchId:string;
}>();
