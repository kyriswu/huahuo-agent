// Invoked by Kubernetes preStop. Return as soon as the local runtime is idle
// so kubelet can send SIGTERM to Mastra's generated server.
const port = process.env.PORT ?? '4111';
const timeoutMs = Number(process.env.HUAHUO_POD_DRAIN_TIMEOUT_MS ?? 270_000);
try {
  const response = await fetch(`http://127.0.0.1:${port}/-/drain`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs + 5_000),
  });
  const result = await response.json();
  if (!response.ok || result.completed !== true) throw Error('AGENT_POD_DRAIN_INCOMPLETE');
} catch {
  console.error('AGENT_POD_DRAIN_INCOMPLETE');
  process.exitCode = 1;
}
