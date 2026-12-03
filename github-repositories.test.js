const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const session = require('express-session');
const { installRepositories, validateFiles, changes, seal, unseal } = require('./github-repositories');
const key = 'ab'.repeat(32);

test('encrypted grants, path validation and file changes', () => {
  const sealed = seal('secret', key);
  assert.equal(unseal(sealed, key), 'secret');
  assert.ok(!sealed.includes('secret'));
  assert.throws(() => unseal(sealed, 'cd'.repeat(32)));
  for (const path of ['../a.js', '/a.js', '.git/config', '.github/workflows/test.yml', 'a\\b.js']) assert.throws(() => validateFiles([{ path, content: '' }]));
  assert.throws(() => validateFiles([{ path: 'a.js', content: 'a'.repeat(129*1024) }]));
  assert.throws(() => validateFiles([{ path: 'a.js', content: '' }, { path: 'a.js', content: '' }]));
  assert.deepEqual(changes([{path:'a.js',content:'old'},{path:'gone.py',content:'old'}], [{path:'a.js',content:'new'},{path:'new.md',content:'new'}]).map(d => d.status), ['modified','deleted','added']);
});

async function fixture(t) {
  const app = express(), store = new session.MemoryStore();
  app.use(express.json()); app.use(session({ secret: 'test-session-secret', resave: false, saveUninitialized: false, store }));
  const state = { push: true, selected: true, head: 'base', writes: [], refs: new Map(), prs: [], prFailure: false, identity: 42 };
  const snapshots = new Map(), publications = new Map();
  app.get('/test-session', (req,res) => { req.session.user = {id:'github:42',username:'coder',full_name:'Coder'}; req.session.repositoryGrant = {token:seal('test-token',key), expires:Date.now()+60000}; res.json({ok:true}); });
  app.get('/test-expire', (req,res) => { req.session.repositoryGrant.expires = 0; res.json({ok:true}); });
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('login/oauth/access_token')) return {ok:true,json:async()=>({access_token:'new-private-token',expires_in:28800})};
    const path = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
    if (options.method === 'POST') state.writes.push({path,body});
    if (path === '/user') return response({id:state.identity, login:'coder'});
    if (path === '/user/installations') return response({installations:[{id:1}]});
    if (path === '/user/installations/1/repositories') return response({repositories:state.selected?[{id:7,full_name:'owner/repo',default_branch:'main'}]:[]});
    if (path === '/repos/owner/repo') return response({id:7,full_name:'owner/repo',owner:{login:'owner'},permissions:{push:state.push}});
    if (path.endsWith('/branches')) return response([{name:'main'}]);
    if (path.endsWith('/git/ref/heads/main')) return response({object:{sha:state.head}});
    if (path.includes('/git/ref/heads/')) return response({object:{sha:state.refs.get(decodeURIComponent(path.split('/heads/')[1]))}});
    if (path.endsWith('/git/commits/base')) return response({tree:{sha:'base-tree'}});
    if (path.endsWith('/git/trees/base-tree')) return response({tree:[{path:'src/main.js',sha:'blob',type:'blob',mode:'100755',size:3},{path:'image.png',type:'blob',mode:'100644',size:3}]});
    if (path.endsWith('/git/blobs/blob')) return response({encoding:'base64',content:Buffer.from('old').toString('base64')});
    if (path.endsWith('/git/trees')) return response({sha:'new-tree'});
    if (path.endsWith('/git/commits')) { if (state.advanceDuringCommit) state.head='advanced'; return response({sha:'new-commit'}); }
    if (path.endsWith('/git/refs')) {
      const branch = body.ref.replace('refs/heads/','');
      if (state.refs.has(branch)) return response({},422);
      state.refs.set(branch,body.sha); return response({});
    }
    if (path.endsWith('/pulls')) {
      if (options.method === 'POST') { if(state.prFailure) return response({},503); state.prs.push({html_url:'https://github.com/owner/repo/pull/1'}); }
      return response(options.method === 'POST' ? state.prs[0] : state.prs);
    }
    throw new Error(`Unexpected test endpoint ${path}`);
  };
  installRepositories(app, {FRONTEND_URL:'http://localhost:5174',GITHUB_APP_CLIENT_ID:'app',GITHUB_APP_CLIENT_SECRET:'secret',GITHUB_APP_CALLBACK_URL:'http://localhost/callback',GITHUB_APP_SLUG:'coderoom',TOKEN_ENCRYPTION_KEY:key}, {fetchImpl, db:{get:async id=>snapshots.get(id),put:async(id,data)=>snapshots.set(id,data),publication:async id=>publications.get(id),claim:async(id,data)=>{if(publications.has(id))throw Error('duplicate');publications.set(id,data);},savePublication:async(id,data)=>publications.set(id, structuredClone(data))}});
  const server = app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const base = `http://127.0.0.1:${server.address().port}`;
  const start = await fetch(base+'/test-session'); const cookie = start.headers.get('set-cookie').split(';')[0];
  async function call(path, body, headers = {}) { const r=await fetch(base+path,{method:body?'POST':'GET',headers:{cookie,origin:'http://localhost:5174',...(body?{'Content-Type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):undefined,redirect:'manual'}); const text=await r.text(); return {status:r.status,data:r.headers.get('content-type')?.includes('json')?JSON.parse(text):text,headers:r.headers}; }
  const importRepo = async () => (await call('/api/github/import',{repositoryId:7,branch:'main'})).data;
  const publish = snapshot => ({snapshotId:snapshot.id,branch:'coderoom/test',message:'Update code',files:[{path:'src/main.js',content:'new'}]});
  return {call,state,importRepo,publish,store};
}
test('repository import preserves directories and modes, excludes binary files, requires authorization', async t => {
  const f=await fixture(t);
  assert.equal((await f.call('/api/github/import',{repositoryId:7,branch:'main'},{cookie:''})).status,401);
  assert.equal((await f.call('/api/github/import',{repositoryId:7,branch:'main'},{origin:'https://evil.test'})).status,403);
  const snapshot=await f.importRepo();
  assert.deepEqual(snapshot.files,[{path:'src/main.js',content:'old',mode:'100755'}]);
  assert.deepEqual(snapshot.skipped,['image.png']);
  f.state.selected=false;
  assert.equal((await f.call(`/api/github/snapshots/${snapshot.id}`)).status,403);
  assert.equal((await f.call('/api/github/publish',f.publish(snapshot))).status,403);
});
test('upstream changes and read-only access reject publication before writes', async t => {
  const f=await fixture(t), snapshot=await f.importRepo();
  f.state.push=false;
  assert.equal((await f.call('/api/github/publish',f.publish(snapshot))).status,403);
  f.state.push=true; f.state.head='upstream';
  const result=await f.call('/api/github/publish',f.publish(snapshot));
  assert.equal(result.status,409); assert.equal(result.data.code,'UPSTREAM_CHANGED'); assert.equal(f.state.writes.length,0);
});
test('publishes only a new branch, preserves modes and attributes the actual publisher; retry is idempotent', async t => {
  const f=await fixture(t), snapshot=await f.importRepo();
  const body=f.publish(snapshot), result=await f.call('/api/github/publish',body);
  assert.equal(result.status,200); assert.equal(result.data.publisher,'coder'); assert.ok(result.data.url);
  assert.equal(f.state.refs.get('coderoom/test'),'new-commit'); assert.equal(f.state.head,'base');
  const commit=f.state.writes.find(w=>w.path.endsWith('/commits')).body;
  assert.equal(commit.author.email,'42+coder@users.noreply.github.com'); assert.deepEqual(commit.parents,['base']);
  const tree=f.state.writes.find(w=>w.path.endsWith('/trees')).body;
  assert.equal(tree.tree[0].mode,'100755'); assert.equal(tree.base_tree,'base-tree');
  const writes=f.state.writes.length;
  assert.equal((await f.call('/api/github/publish',body)).status,200); assert.equal(f.state.writes.length,writes);
  assert.equal((await f.call('/api/github/publish',{...body,message:'Different'})).status,409);
});
test('PR failure reports the created branch and retry completes without duplicate commit', async t => {
  const f=await fixture(t), snapshot=await f.importRepo(); f.state.prFailure=true;
  const body=f.publish(snapshot), result=await f.call('/api/github/publish',body);
  assert.equal(result.status,503); assert.equal(result.data.partial,true);
  f.state.prFailure=false;
  assert.equal((await f.call('/api/github/publish',body)).status,200);
  assert.equal(f.state.writes.filter(w=>w.path.endsWith('/commits')).length,1);
});
test('a concurrent upstream update is detected before creating the branch', async t => {
  const f=await fixture(t), snapshot=await f.importRepo(); f.state.advanceDuringCommit=true;
  const result=await f.call('/api/github/publish',f.publish(snapshot));
  assert.equal(result.status,409); assert.equal(result.data.code,'UPSTREAM_CHANGED');
  assert.equal(f.state.refs.size,0); assert.equal(f.state.prs.length,0);
});
test('an existing unrelated branch is never overwritten', async t => {
  const f=await fixture(t), snapshot=await f.importRepo(); f.state.refs.set('coderoom/test','someone-elses-commit');
  const result=await f.call('/api/github/publish',f.publish(snapshot));
  assert.equal(result.status,409); assert.equal(f.state.refs.get('coderoom/test'),'someone-elses-commit');
  assert.equal(f.state.prs.length,0);
});
test('repository OAuth validates state and account; expired grants and disconnect revoke API access', async t => {
  const f=await fixture(t);
  let start=await f.call('/api/github/connect?returnTo=/room/abc');
  let target=new URL(start.headers.get('location'));
  assert.equal(target.searchParams.get('code_challenge_method'),'S256');
  const invalid=await f.call('/api/github/callback?state=wrong&code=test');
  assert.match(invalid.headers.get('location'),/github=cancelled/);
  start=await f.call('/api/github/connect?returnTo=/room/abc'); target=new URL(start.headers.get('location'));
  f.state.identity=99;
  const mismatch=await f.call(`/api/github/callback?state=${target.searchParams.get('state')}&code=test`);
  assert.match(mismatch.headers.get('location'),/account_mismatch/);
  f.state.identity=42;
  start=await f.call('/api/github/connect?returnTo=/room/abc'); target=new URL(start.headers.get('location'));
  const connected=await f.call(`/api/github/callback?state=${target.searchParams.get('state')}&code=test`);
  assert.match(connected.headers.get('location'),/room\/abc\?github=connected/);
  assert.ok(!JSON.stringify(f.store.sessions).includes('new-private-token'));
  await f.call('/test-expire'); assert.equal((await f.call('/api/github/repositories')).status,401);
  await f.call('/api/github/disconnect',{}); assert.equal((await f.call('/api/github/status')).data.connected,false);
});
