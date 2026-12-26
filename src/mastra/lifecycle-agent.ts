import { Agent, type AgentExecutionOptionsBase, type ToolsInput } from '@mastra/core/agent';
import { MastraModelOutput } from '@mastra/core/stream';
import { podLifecycle } from './pod-lifecycle.js';

type NativeInvocation = (...args: never[]) => Promise<unknown>;

/**
 * Account for native execution after its SSE reader disconnects.
 * consumeStream() waits on the native, shared consumption promise. It does not
 * introduce another reader of fullStream. waitUntil covers asynchronous finish
 * work (including thread title persistence) registered by Mastra.
 */
function trackInvocation<Method extends NativeInvocation>(invoke: Method): Method {
  const tracked = async (...args: Parameters<Method>) => {
    const release = podLifecycle.startTask();
    try {
      const options = args[1] as AgentExecutionOptionsBase<unknown> | undefined;
      const originalWaitUntil = options?.serverless?.waitUntil;
      const executionOptions = {
        ...options,
        serverless: {
          ...options?.serverless,
          waitUntil(promise: Promise<unknown>) {
            podLifecycle.waitUntil(promise);
            originalWaitUntil?.(promise);
          },
        },
      };
      const result = await invoke(...([args[0], executionOptions] as Parameters<Method>));
      if (result instanceof MastraModelOutput) {
        podLifecycle.waitUntil(result.consumeStream());
      }
      return result;
    } finally {
      release();
    }
  };
  return tracked as Method;
}

/** The same Mastra Agent API, with process-local accounting for its native runs. */
export class LifecycleAgent<
  TAgentId extends string = string,
  TTools extends ToolsInput = ToolsInput,
  TOutput = undefined,
> extends Agent<TAgentId, TTools, TOutput> {
  override stream = trackInvocation(super.stream.bind(this));
  override generate = trackInvocation(super.generate.bind(this));
  override resumeStream = trackInvocation(super.resumeStream.bind(this));
  override resumeGenerate = trackInvocation(super.resumeGenerate.bind(this));
}
