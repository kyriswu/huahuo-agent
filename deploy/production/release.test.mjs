import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { CI_PATH, REPOSITORY } from '../../scripts/release/release-events.mjs';
import { candidate, checkPlan, component, requestedByOwner } from './gate.mjs';
import { publish } from './invoke.mjs';

const plan = JSON.parse(readFileSync(new URL('../../scripts/release/plan.json', import.meta.url)));
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const run = { id: 12, run_attempt: 1, path: CI_PATH, head_sha: sha, head_branch: 'main', event: 'push',
  status: 'completed', conclusion: 'success', head_repository: {full_name: REPOSITORY} };
const context = { repository: REPOSITORY, ref: 'refs/heads/main', controlSha: sha, eventName: 'workflow_run', trigger: run };
const job = {name: 'Agent CI', status:'completed', conclusion:'success', head_sha:sha, run_id:12};
function reader(runs = [run], jobs = [job], head = sha) {
  return async path => {
    if (path.startsWith('/actions/workflows/')) return {workflow_runs:runs};
    if (path === '/actions/runs/12/attempts/1/jobs?per_page=100') return {jobs};
    assert.equal(path,'/git/ref/heads/main');
    return {ref:context.ref,object:{type:'commit',sha:head}};
  };
}
test('only the exact Owner publish merge requests automated production approval', async () => {
  const base = 'b'.repeat(40), head = 'c'.repeat(40);
  const commit = { sha, parents: [{ sha: base }, { sha: head }],
    message: 'Huahuo Harness · 合并并发布 #42\n\nmain ' + base + '\nhead ' + head + '\n' };
  const pr = { number: 42, merged: true, merged_by: { id: 5120703 }, merge_commit_sha: sha,
    base: { ref: 'main', sha: base, repo: { full_name: REPOSITORY } }, head: { sha: head, repo: { full_name: REPOSITORY } } };
  const check = (entry = commit, pull = pr) => requestedByOwner(sha, async path => {
    if (path === '/git/commits/' + sha) return entry;
    if (path === '/pulls/42') return pull;
    throw Error('unexpected API');
  });
  assert.equal(await check(), true);
  for (const message of ['Huahuo Harness · 仅合并', 'Merge pull request #42', 'PR title\n\n' + commit.message]) {
    assert.equal(await check({ ...commit, message }), false);
  }
  assert.equal(await check({ ...commit, parents: [{ sha: head }, { sha: base }] }), false);
  assert.equal(await check(commit, { ...pr, merged_by: { id: 1 } }), false);
  assert.equal(await check(commit, { ...pr, merge_commit_sha: head }), false);
  assert.equal(await check(commit, { ...pr, base: { ...pr.base, ref: 'test' } }), false);
});
test('automatic and manual candidates are the same main push', async () => {
  const result = await candidate(context,plan,reader());
  assert.equal(result.ci,'12-1');
  assert.deepEqual(await candidate({...context,eventName:'workflow_dispatch',trigger:null},plan,reader()),result);
});
test('reject wrong provenance and stale approvals', async () => {
  for (const patch of [{head_branch:'test'},{event:'pull_request'},{path:'other'},{conclusion:'failure'},
    {head_repository:{full_name:'fork/repo'}},{head_sha:other},{run_attempt:2}]) {
    await assert.rejects(candidate({...context,trigger:{...run,...patch}},plan,reader()));
  }
  await assert.rejects(candidate({...context,ref:'refs/heads/test'},plan,reader()));
  await assert.rejects(candidate(context,plan,reader([run,{...run,id:13,status:'in_progress'}])));
  await assert.rejects(candidate(context,plan,reader([run],[job],other)),/MAIN_MOVED/);
  await assert.rejects(candidate(context,plan,reader(),'12-2'),/CI_CHANGED/);
  for (const jobs of [[],[job,job],[{...job,conclusion:'skipped'}],[{...job,head_sha:other}]]) {
    await assert.rejects(candidate(context,plan,reader([run],jobs)),/REQUIRED_JOB_FAILED/);
  }
});
test('block unsafe plans', () => {
  for (const patch of [{compatibility:{...plan.compatibility,api:false}}, {services:['web']},
    {rollout:{mode:'automatic',pendingPrerequisites:['database']}},{rollout:{mode:'maintenance'}},
    {rollout:{mode:'staged'}},{backfill:{required:true}},{database:{...plan.database,migrations:['0001.sql']}}]) {
    assert.throws(()=>checkPlan({...plan,...patch}),/REVIEW_REQUIRED/);
  }
});
const env = {PROD_INSTANCE:'i-12345',PROD_COMMAND:'c-12345',PROD_IMAGE:'sample-registry-vpc.cn-beijing.cr.aliyuncs.com/prod/app',
  ENABLED:'true',APPROVED_CI:'12-1',GITHUB_RUN_ID:'15',GITHUB_RUN_ATTEMPT:'1'};
const check = async () => ({sha,ci:'12-1'});
const digest = 'sha256:' + 'd'.repeat(64);
function simulate(patch) {
  let calls = 0;
  return (action, args) => {
    if (calls++ === 0) {
      assert.equal(action,'InvokeCommand');
      assert.deepEqual(JSON.parse(args[args.indexOf('--Parameters')+1]),{sha:sha+'.'+env.GITHUB_RUN_ID});
      assert.equal(action,'InvokeCommand');
      return {InvokeId:'t-12345'};
    }
    assert.equal(action,'DescribeInvocationResults');
    const row = {InstanceId:env.PROD_INSTANCE,CommandId:env.PROD_COMMAND,InvokeId:'t-12345',ExitCode:0,Dropped:0,
      InvocationStatus:'Success',Output:['PRODUCTION_OK',component,sha,env.PROD_IMAGE+'@'+digest].join(' '),...patch};
    return {Invocation:{InvocationResults:{InvocationResult:[row]}}};
  };
}
test('disabled, rerun and stale CI cannot invoke cloud', async () => {
  let calls = 0;
  const call = () => calls++;
  for (const patch of [{ENABLED:''},{GITHUB_RUN_ATTEMPT:'2'},{PROD_COMMAND:''},{PROD_IMAGE:'public.example/image'}]) {
    await assert.rejects(publish({...env,...patch},check,call),/NOT_ARMED/);
  }
  await assert.rejects(publish(env,async()=>({sha,ci:'12-2'}),call),/CI_CHANGED/);
  await assert.rejects(publish(env,()=>candidate(context,plan,reader([run],[job],other)),call),/MAIN_MOVED/);
  assert.equal(calls,0);
});
test('only accept a matching, complete receipt', async () => {
  const wait = async () => {};
  assert.equal((await publish(env,check,simulate(),wait)).image,env.PROD_IMAGE+'@'+digest);
  for (const patch of [{InstanceId:'i-67890'},{InvokeId:'t-67890'},{ExitCode:1},{Dropped:1},{Output:'OK'},
    {Output:['PRODUCTION_OK',component,other,env.PROD_IMAGE+'@'+digest].join(' ')}]) {
    await assert.rejects(publish(env,check,simulate(patch),wait),/WRONG_TARGET|ROLLOUT_UNVERIFIED/);
  }
});
