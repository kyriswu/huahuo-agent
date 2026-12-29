import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CI_PATH, REPOSITORY, githubReader, isSha, readReleaseEventContext, verifyCiTrigger } from '../../scripts/release/release-events.mjs';
import { reviewReleasePlan } from '../../scripts/release/release-plan.mjs';

export const component = 'agent';
const finalJob = 'Agent CI';
const allowed = ['agent'];
const required = ['database', 'api', 'configuration', 'skills'];

export function checkPlan(plan) {
  const pending = plan.rollout?.pendingPrerequisites;
  if (plan.version !== 1 || typeof plan.id !== 'string' || !/^[a-z0-9-]{3,64}$/.test(plan.id)
    || !Array.isArray(plan.services) || !plan.services.length || plan.services.some(s => !allowed.includes(s))
    || new Set(plan.services).size !== plan.services.length
    || required.some(key => plan.compatibility?.[key] !== true)
    || Object.values(plan.compatibility).some(value => value !== true)
    || !Array.isArray(plan.database?.migrations) || plan.database.migrations.length
    || (plan.database.dataChange?.mode ?? plan.database.dataChange) !== 'none'
    || !Array.isArray(plan.configuration?.changes)
    || (plan.pendingPrerequisites !== undefined && (!Array.isArray(plan.pendingPrerequisites) || plan.pendingPrerequisites.length))
    || (plan.backfill !== undefined && plan.backfill?.required !== false)
    || (plan.rollout !== undefined && plan.rollout?.mode !== 'automatic')
    || (pending !== undefined && (!Array.isArray(pending) || pending.length))
    || plan.maintenance || plan.smoke !== 'health') throw Error('PRODUCTION_REVIEW_REQUIRED');
}

// Only the reviewed merge itself can request production. PR text and branch names are untrusted.
export async function requestedByOwner(sha, read) {
  const commit = await read('/git/commits/' + sha);
  const intent = /^Huahuo Harness · 合并并发布 #([1-9]\d*)\n\nmain ([a-f0-9]{40})\nhead ([a-f0-9]{40})$/.exec(
    commit.message?.trimEnd() ?? '');
  if (!intent || commit.sha !== sha || commit.parents?.length !== 2
    || commit.parents[0].sha !== intent[2] || commit.parents[1].sha !== intent[3]) return false;
  const pr = await read('/pulls/' + intent[1]);
  return pr.number === Number(intent[1]) && pr.merged === true && pr.merge_commit_sha === sha
    && pr.merged_by?.id === 5120703 && pr.base?.ref === 'main' && pr.base.repo?.full_name === REPOSITORY
    && pr.base.sha === intent[2] && pr.head?.sha === intent[3] && pr.head.repo?.full_name === REPOSITORY;
}

// Re-read the latest push and the actual required job, even on manual dispatch.
export async function verifyMainCi(ctx, read, expected) {
  const sha = ctx.controlSha;
  if (ctx.repository !== REPOSITORY || ctx.ref !== 'refs/heads/main' || !isSha(sha)
    || !['workflow_run', 'workflow_dispatch'].includes(ctx.eventName)) throw Error('MAIN_ONLY');
  const event = { ...ctx, eventName: 'workflow_run' };
  if (ctx.eventName === 'workflow_run') verifyCiTrigger(ctx, 'main');
  const list = await read('/actions/workflows/' + CI_PATH.split('/').pop()
    + '/runs?branch=main&event=push&head_sha=' + sha + '&per_page=100');
  const latest = list.workflow_runs?.sort((a,b) => b.id - a.id)[0];
  verifyCiTrigger({ ...event, trigger: latest }, 'main');
  const key = latest.id + '-' + latest.run_attempt;
  if (!Number.isSafeInteger(latest.run_attempt) || latest.run_attempt < 1 || latest.head_sha !== sha
    || (expected !== undefined && expected !== key) || (ctx.eventName === 'workflow_run'
      && (ctx.trigger.head_sha !== sha || ctx.trigger.id !== latest.id || ctx.trigger.run_attempt !== latest.run_attempt))) {
    throw Error('CI_CHANGED');
  }
  const { jobs } = await read('/actions/runs/' + latest.id + '/attempts/' + latest.run_attempt + '/jobs?per_page=100');
  const matches = jobs.filter(job => job.name === finalJob);
  if (matches.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success'
    || matches[0].head_sha !== sha || matches[0].run_id !== latest.id) throw Error('REQUIRED_JOB_FAILED');
  const ref = await read('/git/ref/heads/main');
  if (ref.ref !== ctx.ref || ref.object?.type !== 'commit' || ref.object.sha !== sha) throw Error('MAIN_MOVED');
  return { sha, ci: key };
}

async function readPlan() {
  return JSON.parse(await readFile('scripts/release/plan.json', 'utf8'));
}

export async function prepareMainRelease(ctx, plan, read, operation) {
  const { sha, ci } = await verifyMainCi(ctx, read);
  reviewReleasePlan(plan);
  const publish = ctx.eventName === 'workflow_run' ? await requestedByOwner(sha, read) : operation === 'release';
  if (publish || operation === 'preview') checkPlan(plan);
  const keys = plan.configuration.changes.map(change => change.key);
  const summary = [
    '### Agent 主线发布摘要', '',
    `- 提交 \`${sha}\` · CI \`${ci}\``,
    `- 清单 \`${plan.id}\` · 服务 ${plan.services.join('、')} · ${plan.database.migrations.length} 项迁移`,
    `- 配置变更：${keys.join('、') || '无'}`,
    publish ? '- 已请求正式发布，部署须通过 production 审批。' : '- 仅生成摘要，未请求正式发布。',
    '',
  ].join('\n');
  return { ci, publish, summary };
}

export async function verify(env = process.env) {
  checkPlan(await readPlan());
  return verifyMainCi(await readReleaseEventContext(env), githubReader(env.GH_TOKEN), env.APPROVED_CI);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--verify') {
    await verify();
  } else {
    const { ci, publish, summary } = await prepareMainRelease(await readReleaseEventContext(), await readPlan(),
      githubReader(process.env.GH_TOKEN), process.env.RELEASE_OPERATION);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `ci=${ci}\npublish=${publish}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}
