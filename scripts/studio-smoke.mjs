import { spawn } from 'node:child_process';
import net from 'node:net';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
// Built artifact test: loopback HTTP, in-memory storage, no model/SMS/DB calls.
const root=fileURLToPath(new URL('../',import.meta.url));
const production=process.argv.includes('--production');
const probe=net.createServer(); await new Promise(r=>probe.listen(0,'127.0.0.1',r));
const port=probe.address().port; await new Promise(r=>probe.close(r));
const env={}; for(const key of ['PATH','HOME','TMPDIR','VOLTA_HOME'])if(process.env[key])env[key]=process.env[key];
Object.assign(env,{APP_ENV:'test',NODE_ENV:'production',MASTRA_SKIP_DOTENV:'true',MASTRA_TELEMETRY_DISABLED:'1',MASTRA_POSTGRES_PASSWORD:'',HUAHUO_STUDIO_AUTH_ENABLED:'true',HUAHUO_AGENT_PUBLIC_PATH:'/agent',HUAHUO_STUDIO_ORIGIN:`http://127.0.0.1:${port}`,HUAHUO_SERVER_BASE_URL:'http://127.0.0.1:1',MASTRA_STUDIO_PATH:`${root}/.mastra/output/studio`,MASTRA_HOST:'127.0.0.1',PORT:String(port)});
// Studio smoke uses only its ephemeral HTTP port. Metrics have separate tests.
env.METRICS_ENABLED='false';
if (production) Object.assign(env,{APP_ENV:'production',HUAHUO_STUDIO_AUTH_ENABLED:'false',HUAHUO_SERVER_BASE_URL:'http://server.fixture.invalid'});
const child=spawn(process.execPath,['.mastra/output/index.mjs'],{cwd:root,env,stdio:['ignore','pipe','pipe']});
let logs='';child.stdout.on('data',s=>logs+=s);child.stderr.on('data',s=>logs+=s);
const base=`http://127.0.0.1:${port}`;
const headers={'x-huahuo-user-id':'a0000000-0000-4000-8000-000000000001','x-huahuo-session-id':'c0000000-0000-4000-8000-000000000003','x-huahuo-auth-method':'bearer','x-trace-id':'build-smoke'};
try{
 let ready=false;for(let n=0;n<100;n++){try{if((await fetch(base+'/health')).ok){ready=true;break;}}catch{}if(child.exitCode!==null)throw new Error('BUILT_SERVER_EXITED');await new Promise(r=>setTimeout(r,150));}
 assert(ready,'BUILT_SERVER_NOT_READY');
 const request=(path,withIdentity=true)=>fetch(base+path,{headers:withIdentity?headers:{},redirect:'manual',signal:AbortSignal.timeout(4000)});
 assert.equal((await request('/api/agents',false)).status,401);
 const api=await request('/api/agents');assert.equal(api.status,200);
 const agentList=await api.json();
 const specialists=['language-style','topic-recommendation','personal-ip','marketing','vlog-design','creative-refinement','video-analysis','content-sources','personal-inquiry'];
 for(const id of ['huox','deep-positioning',...specialists]) assert.equal(agentList[id]?.id,id,'AGENT_MISSING_FROM_BUILT_STUDIO');
 assert.deepEqual(Object.keys(agentList.huox.agents).sort(),specialists.sort());
 assert.deepEqual(Object.keys(agentList['deep-positioning'].agents),[]);
 if (production) {
  const html=await readFile(`${root}/.mastra/output/studio/index.html`,'utf8');
  const asset=/<script type="module"[^>]*src="\.\/([^"]+)"/.exec(html)?.[1];assert(asset,'STUDIO_ASSET_MISSING');
  assert.equal((await request('/agent/')).status,404);
  assert.equal((await request('/agent/'+asset)).status,404);
  console.log(JSON.stringify({status:'passed',checks:['production-studio-404','production-studio-assets-404','trusted-native-api','anonymous-api-401'],externalServices:false}));
 } else {
 assert.equal((await request('/studio-auth/capabilities',false)).status,401);
 const capabilities=await fetch(base+'/studio-auth/capabilities',{headers:{...headers,'x-huahuo-auth-method':'cookie'},redirect:'manual',signal:AbortSignal.timeout(4000)});
 assert.equal(capabilities.status,200);
 assert.deepEqual(await capabilities.json(),{enabled:false,login:null},'GATEWAY_SESSION_NOT_RECOGNIZED_BY_STUDIO');
 assert.equal(capabilities.headers.get('cache-control'),'no-store');
 const nativeCapabilities=await request('/api/auth/capabilities');assert.equal(nativeCapabilities.status,200);
 assert.deepEqual(await (await request('/studio-auth/capabilities')).json(),await nativeCapabilities.json(),'BEARER_CAPABILITIES_CONTRACT_CHANGED');
 assert.equal((await request('/agent/',false)).status,401);
 const logout=await fetch(base+'/studio-auth/logout',{method:'POST',headers,redirect:'manual'});assert.equal(logout.status,404);
 const login=await request('/studio-login',false);assert.equal(login.status,200);assert((await login.text()).includes('/agent/studio-auth/'));
 const page=await request('/agent/');assert.equal(page.status,200);const html=await page.text();
 assert(html.includes('<base href="/agent/"'),'BASE_PATH_MISSING');
 assert(html.includes("window.MASTRA_API_PREFIX = '/agent/api';"),'API_PREFIX_MISSING');
 assert(html.includes("window.MASTRA_AUTO_DETECT_URL = 'true';"),'PUBLIC_ORIGIN_MISSING');
 const labelsMatch = /<script id="huahuo-studio-skill-labels">\s*\(\(\) => \{\s*const labels = ([^\n]+);/u.exec(html);
 assert(labelsMatch, 'STUDIO_SKILL_LABELS_MISSING');
 const labels = JSON.parse(labelsMatch[1]);
 const skillIds = new Set();
 for (const id of [...specialists, 'deep-positioning']) {
   for (const { name } of agentList[id].skills) {
     if (skillIds.has(name)) continue;
     skillIds.add(name);
     const detail = await request('/api/agents/' + id + '/skills/' + name);
     assert.equal(detail.status, 200);
     const skill = await detail.json();
     assert.equal(skill.name, name, 'SKILL_IDENTIFIER_CHANGED');
     assert.equal(labels[name], skill.metadata.display_name, 'STUDIO_SKILL_LABEL_MISMATCH');
   }
 }
 assert.equal(labels['an-marketing'], '引流获客视频全流程');
 assert.deepEqual(Object.keys(labels).sort(), [...skillIds].sort());
 const js=/<script type="module"[^>]*src="\.\/([^"]+)"/.exec(html)?.[1];assert(js,'STUDIO_ASSET_MISSING');
 assert.equal((await request('/agent/'+js)).status,200);
 console.log(JSON.stringify({status:'passed',checks:['built-native-Studio-html','prefixed-assets','public-login-links','gateway-cookie-Studio-login','trusted-native-api','anonymous-api-401','localized-skill-labels'],externalServices:false}));
 }
 // A Studio tab keeps this subscription open. It should not hold up preStop.
 let refreshReader;
 if (!production) {
  const refresh=await request('/agent/refresh-events');
  assert.equal(refresh.status,200);
  refreshReader=refresh.body.getReader();
  assert(new TextDecoder().decode((await refreshReader.read()).value).includes('connected'));
 }
 const beforeDrain=await request('/readyz',false);
 assert.equal(beforeDrain.status,200);assert.equal((await beforeDrain.json()).ready,true);
 const drained=await fetch(base+'/-/drain',{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000)});
 assert.equal(drained.status,200);assert.deepEqual(await drained.json(),{completed:true,pending:0});
 assert.equal((await request('/readyz',false)).status,503);
 assert.equal((await request('/health',false)).status,200);
 const rejected=await request('/api/agents');
 assert.equal(rejected.status,503);assert.equal((await rejected.json()).error.code,'AGENT_DRAINING');
 await refreshReader?.cancel();
 console.log(JSON.stringify({status:'passed',checks:['loopback-pod-drain','readiness-off-liveness-on','draining-admission-503',...(!production?['idle-studio-subscription']:[])]}));
}catch(error){console.error(error);console.error(logs.slice(-2500));process.exitCode=1;}finally{child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null)return resolve();child.once('exit',resolve);const t=setTimeout(()=>child.kill('SIGKILL'),5000);t.unref();});}
