import { describe, expect, it } from 'vitest';
// @ts-expect-error Release tooling uses dependency-free JavaScript.
import { prepareMainRelease } from '../../deploy/production/gate.mjs';

const repo = 'kyriswu/huahuo-agent';
const sha = 'a'.repeat(40), base = 'b'.repeat(40), head = 'c'.repeat(40);
const run = { id: 17, run_attempt: 1, path: '.github/workflows/agent-ci.yml', head_sha: sha, head_branch: 'main',
  event: 'push', status: 'completed', conclusion: 'success', head_repository: { full_name: repo } };
const context = { repository: repo, eventName: 'workflow_run', ref: 'refs/heads/main', controlSha: sha, trigger: run };
const manual = { ...context, eventName: 'workflow_dispatch', trigger: null };
const plan = { version: 1, id: 'ready-main', baseRevision: base, services: ['agent'], smoke: 'health',
  database: { migrations: [], mastraStorage: 'framework-managed', dataChange: 'none' },
  compatibility: { api: true, database: true, skills: true, configuration: true },
  configuration: { mode: 'reuse', reviewedFiles: ['.env.example'],
    changes: [{ key: 'PUBLIC_FEATURE', operation: 'add', required: false, value: 'fixture-private-value' }] } };
const publishMessage = `Huahuo Harness · 合并并发布 #42\n\nmain ${base}\nhead ${head}`;

function reader(message?: string) {
  return async (path: string) => {
    if (path === `/actions/workflows/agent-ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=100`) return { workflow_runs: [run] };
    if (path === '/actions/runs/17/attempts/1/jobs?per_page=100') return { jobs: [
      { name: 'Agent CI', status: 'completed', conclusion: 'success', head_sha: sha, run_id: 17 },
    ] };
    if (path === '/git/ref/heads/main') return { ref: context.ref, object: { type: 'commit', sha } };
    if (message && path === '/git/commits/' + sha) return { sha, message, parents: [{ sha: base }, { sha: head }] };
    if (message === publishMessage && path === '/pulls/42') return { number: 42, merged: true, merged_by: { id: 5120703 }, merge_commit_sha: sha,
      base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } };
    throw Error('Unexpected GitHub request');
  };
}

describe('Agent main release summary', () => {
  const pendingPlan = { ...plan, compatibility: { ...plan.compatibility, api: false } };

  it.each(['Huahuo Harness · 仅合并', 'Merge pull request #42'])('summarizes %s with no request for approval', async message => {
    const result = await prepareMainRelease(context, pendingPlan, reader(message));
    expect(result.publish).toBe(false);
    expect(result.ci).toBe('17-1');
    for (const text of [sha, plan.id, '0 项迁移', 'PUBLIC_FEATURE', '未请求正式发布']) expect(result.summary).toContain(text);
    expect(result.summary).not.toContain('fixture-private-value');
  });

  it('requests approval only for an eligible Owner publish merge or explicit manual release', async () => {
    expect((await prepareMainRelease(context, plan, reader(publishMessage))).publish).toBe(true);
    expect((await prepareMainRelease(manual, plan, reader(), 'release')).publish).toBe(true);
    expect((await prepareMainRelease(manual, plan, reader(), 'preview')).publish).toBe(false);
    expect((await prepareMainRelease(manual, plan, reader())).publish).toBe(false);
    // A workflow_run cannot use a manual input to override the merge intent.
    expect((await prepareMainRelease(context, plan, reader('Huahuo Harness · 仅合并'), 'release')).publish).toBe(false);
    await expect(prepareMainRelease(context, pendingPlan, reader(publishMessage))).rejects.toThrow('PRODUCTION_REVIEW_REQUIRED');
    await expect(prepareMainRelease(manual, pendingPlan, reader(), 'release')).rejects.toThrow('PRODUCTION_REVIEW_REQUIRED');
  });

  it.each([{ conclusion: 'failure' }, { head_branch: 'test' }, { id: 18 }, { head_sha: head }])('rejects an unverified main CI', async patch => {
    await expect(prepareMainRelease({ ...context, trigger: { ...run, ...patch } }, plan, reader())).rejects.toThrow();
  });
});
