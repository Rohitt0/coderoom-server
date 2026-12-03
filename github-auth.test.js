const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const session = require('express-session');
const { installGithubAuth, safePath } = require('./github-auth');

test('return paths cannot redirect offsite or inject bootstrap credentials', () => {
  for (const value of ['//evil.test', '/\\evil.test', '/.//evil.test', 'https://evil.test', '/\nfoo']) assert.equal(safePath(value), '/');
  assert.equal(safePath('/room/abc?access_token=bad&app_id=bad&ok=1'), '/room/abc?ok=1');
});

test('GitHub flow binds state, uses PKCE, rotates sessions and supports logout', async t => {
  const app = express();
  const store = new session.MemoryStore();
  let exchanges = 0;
  installGithubAuth(app, { AUTH_PROVIDER: 'github', GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret',
    GITHUB_CALLBACK_URL: 'http://localhost/callback', SESSION_SECRET: 'a'.repeat(48), MONGO_URI: 'unused', FRONTEND_URL: 'http://localhost:5173' }, {
    store, fetchImpl: async (url, options) => {
      if (url.includes('access_token')) {
        exchanges++;
        assert.equal(JSON.parse(options.body).code_verifier.length, 43);
        return { ok: true, json: async () => ({ access_token: 'private-token' }) };
      }
      return { ok: true, json: async () => ({ id: 42, login: 'developer', name: 'Developer' }) };
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const start = await fetch(`${base}/api/auth/github?returnTo=/room/abc`, { redirect: 'manual' });
  const cookie = start.headers.get('set-cookie').split(';')[0];
  assert.match(start.headers.get('set-cookie'), /HttpOnly/);
  const target = new URL(start.headers.get('location'));
  assert.equal(target.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(target.searchParams.has('scope'), false);
  const mismatch = await fetch(`${base}/api/auth/github/callback?state=wrong&code=abc`, { headers: { cookie }, redirect: 'manual' });
  assert.match(mismatch.headers.get('location'), /error=github/);
  assert.equal(exchanges, 0);
  const restart = await fetch(`${base}/api/auth/github?returnTo=/room/abc`, { headers: { cookie }, redirect: 'manual' });
  const state = new URL(restart.headers.get('location')).searchParams.get('state');
  const result = await fetch(`${base}/api/auth/github/callback?state=${state}&code=abc`, { headers: { cookie }, redirect: 'manual' });
  assert.equal(result.headers.get('location'), 'http://localhost:5173/room/abc');
  const signedCookie = result.headers.get('set-cookie').split(';')[0];
  assert.notEqual(signedCookie, cookie);
  const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: signedCookie } })).json();
  assert.equal(me.user.id, 'github:42');
  const replay = await fetch(`${base}/api/auth/github/callback?state=${state}&code=abc`, { headers: { cookie }, redirect: 'manual' });
  assert.match(replay.headers.get('location'), /error=github/);
  assert.equal(exchanges, 1);
  assert.equal(JSON.stringify(store.sessions).includes('private-token'), false);
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: signedCookie, origin: 'https://evil.test' } })).status, 403);
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: signedCookie, origin: 'http://localhost:5173' } })).status, 204);
  assert.equal((await (await fetch(`${base}/api/auth/me`, { headers: { cookie: signedCookie } })).json()).user, null);
});

test('sessions survive application recreation; expired OAuth and expired sessions are rejected', async t => {
  const store = new session.MemoryStore();
  const env = { AUTH_PROVIDER:'github', GITHUB_CLIENT_ID:'client', GITHUB_CLIENT_SECRET:'secret', GITHUB_CALLBACK_URL:'http://localhost/callback', SESSION_SECRET:'a'.repeat(48), MONGO_URI:'unused', FRONTEND_URL:'http://localhost:5173' };
  let exchanges = 0;
  async function startApp() {
    const app=express(); installGithubAuth(app,env,{store,fetchImpl:async(url)=>{if(url.includes('access_token')){exchanges++;return {ok:true,json:async()=>({access_token:'private'})};}return {ok:true,json:async()=>({id:42,login:'coder'})};}});
    const server=app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
    t.after(()=>{server.closeAllConnections();server.close();}); return `http://127.0.0.1:${server.address().port}`;
  }
  const base=await startApp();
  const start=await fetch(base+'/api/auth/github?returnTo=/room/keep',{redirect:'manual'});
  const cookie=start.headers.get('set-cookie').split(';')[0];
  const state=new URL(start.headers.get('location')).searchParams.get('state');
  const id=Object.keys(store.sessions)[0], data=JSON.parse(store.sessions[id]); data.oauth.expires=0; store.sessions[id]=JSON.stringify(data);
  const expired=await fetch(`${base}/api/auth/github/callback?state=${state}&code=code`,{headers:{cookie},redirect:'manual'});
  assert.match(expired.headers.get('location'),/returnTo=%2Froom%2Fkeep/); assert.equal(exchanges,0);
  const restart=await fetch(base+'/api/auth/github?returnTo=/room/keep',{headers:{cookie},redirect:'manual'});
  const nextState=new URL(restart.headers.get('location')).searchParams.get('state');
  const signed=await fetch(`${base}/api/auth/github/callback?state=${nextState}&code=code`,{headers:{cookie},redirect:'manual'});
  const signedCookie=signed.headers.get('set-cookie').split(';')[0];
  const second=await startApp();
  assert.equal((await(await fetch(second+'/api/auth/me',{headers:{cookie:signedCookie}})).json()).user.id,'github:42');
  const signedId=Object.keys(store.sessions).find(k=>JSON.parse(store.sessions[k]).user);
  const stored=JSON.parse(store.sessions[signedId]); stored.cookie.expires=new Date(0).toISOString(); store.sessions[signedId]=JSON.stringify(stored);
  assert.equal((await(await fetch(second+'/api/auth/me',{headers:{cookie:signedCookie}})).json()).user,null);
});
