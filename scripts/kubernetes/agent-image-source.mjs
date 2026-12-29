import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { REPOSITORY as repository, CI_PATH as ciPath, readReleaseEventContext, verifyCiTrigger } from '../release/release-events.mjs';
const sha = /^[a-f0-9]{40}$/u;
const hostLabel = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const registryPattern = new RegExp(`^${hostLabel}(?:\\.${hostLabel})*(?::[1-9][0-9]{0,4})?$`, 'u');
const imageComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/u;

export async function resolveAgentImageSource(env = process.env, fetchImpl = fetch) {
  const sourceSha = env.AGENT_IMAGE_SOURCE_SHA ?? '';
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== 'refs/heads/main'
    || !['workflow_dispatch', 'workflow_run'].includes(env.GITHUB_EVENT_NAME) || env.GITHUB_REF_PROTECTED !== 'true'
    || !sha.test(env.GITHUB_SHA ?? '') || !sha.test(sourceSha)) {
    throw Error('AGENT_IMAGE_SOURCE_NOT_VERIFIED');
  }

  const imageRepository = env.AGENT_IMAGE_REPOSITORY ?? '';
  const [registry, ...path] = imageRepository.split('/');
  if (imageRepository.length > 255 || !registryPattern.test(registry)
    || (!registry.includes('.') && !registry.includes(':')) || !path.length
    || path.some(part => !imageComponent.test(part)) || Number(registry.split(':')[1]) > 65535) {
    throw Error('AGENT_IMAGE_REPOSITORY_INVALID');
  }
  const token = env.GH_TOKEN;
  if (!token || /[\r\n]/u.test(token)) throw Error('AGENT_IMAGE_SOURCE_NOT_VERIFIED');
  const read = async path => {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
    if (!response.ok) throw Error();
    return response.json();
  };

  try {
    const trigger = env.GITHUB_EVENT_NAME === 'workflow_run'
      ? verifyCiTrigger(await readReleaseEventContext(env), 'test') : null;
    if (trigger && trigger.head_sha !== sourceSha) throw Error();
    const branch = await read('/branches/test');
    if (branch?.name !== 'test' || branch.protected !== true || branch.commit?.sha !== sourceSha) throw Error();
    const query = new URLSearchParams({ branch: 'test', event: 'push', status: 'success', head_sha: sourceSha, per_page: '10' });
    const result = await read(`/actions/workflows/agent-ci.yml/runs?${query}`);
    if (!Array.isArray(result?.workflow_runs) || !result.workflow_runs.some(run =>
      (!trigger || (run?.id === trigger.id && run.run_attempt === trigger.run_attempt))
      && run?.head_sha === sourceSha && run.head_branch === 'test' && run.event === 'push'
      && run.status === 'completed' && run.conclusion === 'success' && run.path === ciPath
      && run.head_repository?.full_name === repository)) throw Error();
  } catch {
    throw Error('AGENT_IMAGE_SOURCE_NOT_VERIFIED');
  }

  return { source_sha: sourceSha, image_repository: imageRepository };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const candidate = await resolveAgentImageSource();
    await appendFile(process.env.GITHUB_OUTPUT, Object.entries(candidate).map(([key, value]) => `${key}=${value}\n`).join(''));
  } catch (error) {
    console.error(error?.message === 'AGENT_IMAGE_REPOSITORY_INVALID'
      ? error.message : 'AGENT_IMAGE_SOURCE_NOT_VERIFIED');
    process.exitCode = 1;
  }
}
