import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { component, verify } from './gate.mjs';

function ecs(action, args) {
  try {
    return JSON.parse(execFileSync('aliyun', ['ecs', action, '--region', 'cn-beijing', '--RegionId', 'cn-beijing',
      '--retry-count', '0', '--yes', ...args], { encoding: 'utf8', timeout: 20000, stdio: ['ignore','pipe','pipe'] }));
  } catch { throw Error('CLOUD_RESULT_UNKNOWN_CHECK_BEFORE_RETRY'); }
}

export async function publish(env, readCandidate, call = ecs, wait = delay) {
  const { PROD_INSTANCE: host, PROD_COMMAND: command, PROD_IMAGE: image, GITHUB_RUN_ID: run } = env;
  if (env.ENABLED !== 'true' || !/^i-[a-zA-Z0-9]{5,80}$/.test(host ?? '') || !/^c-[a-zA-Z0-9]{5,80}$/.test(command ?? '')
    || !/^[a-z0-9-]+-registry-vpc\.cn-beijing\.cr\.aliyuncs\.com\/[a-z0-9_-]+\/[a-z0-9._-]+$/.test(image ?? '')
    || !/^\d+$/.test(run ?? '') || !/^\d+-\d+$/.test(env.APPROVED_CI ?? '') || env.GITHUB_RUN_ATTEMPT !== '1') {
    throw Error('PRODUCTION_NOT_ARMED');
  }
  const { sha, ci } = await readCandidate(env);
  if (ci !== env.APPROVED_CI) throw Error('CI_CHANGED');
  const { InvokeId: id } = call('InvokeCommand', ['--CommandId', command, '--InstanceId.1', host,
    '--RepeatMode', 'Once', '--ClientToken', 'production-' + component + '-' + run,
    '--Parameters', JSON.stringify({ sha: sha + '.' + run })]);
  if (!/^t-[A-Za-z0-9]{5,80}$/.test(id ?? '')) throw Error('SUBMISSION_UNKNOWN');

  const deadline = Date.now() + 85 * 60000;
  while (Date.now() < deadline) {
    await wait(10000);
    const response = call('DescribeInvocationResults', ['--CommandId', command, '--InstanceId', host,
      '--InvokeId', id, '--ContentEncoding', 'PlainText', '--MaxResults', '1']);
    const data = response.Invocation;
    const rows = data?.InvocationResults?.InvocationResult;
    if (!Array.isArray(rows) || rows.length > 1 || data.TotalCount > 1 || data.NextToken || response.NextToken) throw Error('AMBIGUOUS_RESULT');
    if (!rows.length) continue;
    const item = rows[0];
    if (item.InstanceId !== host || item.CommandId !== command || item.InvokeId !== id) throw Error('WRONG_TARGET');
    if (['Pending','Running','Stopping'].includes(item.InvocationStatus)) continue;
    const receipt = /^PRODUCTION_OK (server|agent) ([a-f0-9]{40}) ([a-z0-9._/-]+)@(sha256:[a-f0-9]{64})\r?\n?$/.exec(item.Output);
    if (item.InvocationStatus !== 'Success' || item.ExitCode !== 0 || item.ErrorCode || item.Dropped !== 0
      || !receipt || receipt[1] !== component || receipt[2] !== sha || receipt[3] !== image) throw Error('ROLLOUT_UNVERIFIED');
    return { component, sha, ci, image: image + '@' + receipt[4], invocation: id };
  }
  throw Error('TIMEOUT_CHECK_BEFORE_RETRY');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const receipt = await publish(process.env, verify);
  const { sha, ci, image } = receipt;
  const summary = { component, sha, ci, digest: image.split('@')[1] };
  await appendFile(process.env.GITHUB_STEP_SUMMARY, '### Verified production rollout\n\n    ' + JSON.stringify(summary) + '\n');
}
