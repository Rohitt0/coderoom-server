const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { safePath } = require('./github-auth');

const LIMIT = 1024 * 1024;
const MAX_FILES = 200;
const Snapshot = mongoose.model('RepositorySnapshot', new mongoose.Schema({
  _id: String, data: mongoose.Schema.Types.Mixed,
}));
const Publication = mongoose.model('RepositoryPublication', new mongoose.Schema({
  _id: String, data: mongoose.Schema.Types.Mixed,
}));
const database = {
  get: async (id) => (await Snapshot.findById(id).lean())?.data,
  put: async (id, data) => Snapshot.create({ _id: id, data }),
  publication: async (id) => (await Publication.findById(id).lean())?.data,
  claim: async (id, data) => Publication.create({ _id: id, data }),
  savePublication: async (id, data) => Publication.replaceOne({ _id: id }, { _id: id, data }, { upsert: true }),
};
function fail(status, message, extra = {}) { return Object.assign(new Error(message), { status, ...extra }); }
function supported(path) {
  return typeof path === 'string' && path.length <= 500 && !/[\\\x00-\x1f]/.test(path)
    && !path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')
    && !path.toLowerCase().startsWith('.github/')
    && (/\.(js|jsx|ts|tsx|mjs|cjs|py|json|md|txt|css|html|yml|yaml|toml|svg|sql|sh)$/i.test(path)
      || /(^|\/)(Dockerfile|Makefile|LICENSE|\.gitignore|\.editorconfig)$/.test(path));
}
function validateFiles(files) {
  if (!Array.isArray(files) || files.length > MAX_FILES) throw fail(400, 'Import/publish supports up to 200 text files.');
  const seen = new Set(); let bytes = 0;
  for (const file of files) {
    if (!file || !supported(file.path) || typeof file.content !== 'string' || file.content.includes('\0') || seen.has(file.path)) throw fail(400, 'Invalid, unsupported, or duplicate file path.');
    seen.add(file.path); bytes += Buffer.byteLength(file.content);
    if (Buffer.byteLength(file.content) > 128 * 1024 || bytes > LIMIT) throw fail(413, 'Text files must be under 128 KiB each and 1 MiB combined.');
  }
  for (const path of seen) {
    const parts = path.split('/'); parts.pop();
    while (parts.length) { if (seen.has(parts.join('/'))) throw fail(400, 'A file cannot also be a folder.'); parts.pop(); }
  }
  return files;
}
function changes(base, files) {
  const before = new Map(base.map(f => [f.path, f]));
  const after = new Map(files.map(f => [f.path, f]));
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap(path => {
    const a = before.get(path), b = after.get(path);
    return a?.content === b?.content ? [] : [{ path, status: !a ? 'added' : !b ? 'deleted' : 'modified', before: a?.content ?? '', after: b?.content ?? '' }];
  });
}
function seal(token, key) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  return Buffer.concat([iv, cipher.update(token), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
function unseal(value, key) {
  const data = Buffer.from(value, 'base64'), decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString();
}
function installRepositories(app, env = process.env, { fetchImpl = fetch, db = database } = {}) {
  const configured = ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_APP_CALLBACK_URL', 'GITHUB_APP_SLUG', 'TOKEN_ENCRYPTION_KEY'].every(k => env[k]);
  if (configured && !/^[a-f0-9]{64}$/i.test(env.TOKEN_ENCRYPTION_KEY)) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 random bytes encoded as hex');
  const frontend = env.FRONTEND_URL ? new URL(env.FRONTEND_URL).origin : '';
  const save = req => new Promise((resolve, reject) => req.session.save(e => e ? reject(e) : resolve()));
  const route = fn => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!req.session?.user) throw fail(401, 'Your GitHub sign-in session has expired. Sign in again; your room files are still saved.');
      if (!configured) throw fail(503, 'Repository access is not configured on this server.');
      if (req.method !== 'GET' && req.get('origin') !== frontend) throw fail(403, 'Invalid request origin.');
      await fn(req, res);
    } catch (e) { res.status(e.status || 503).json({ error: e.status ? e.message : 'GitHub or CodeRoom storage is unavailable. Retry shortly.', ...(e.details || {}) }); }
  };
  async function api(req, path, method = 'GET', body) {
    const grant = req.session.repositoryGrant;
    if (!grant || grant.expires <= Date.now()) throw fail(401, 'Repository authorization expired. Reconnect GitHub repositories to continue.');
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method, headers: { Authorization: `Bearer ${unseal(grant.token, env.TOKEN_ENCRYPTION_KEY)}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'CodeRoom', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw fail(response.status === 401 ? 401 : response.status === 404 || response.status === 403 ? 403 : response.status === 422 ? 409 : 503,
      response.status === 401 ? 'Repository authorization expired or was revoked. Reconnect GitHub.' : response.status === 422 ? 'GitHub rejected this operation. The branch may already exist or repository rules may prevent it.' : response.status === 403 || response.status === 404 ? 'GitHub denied access. Check your repository selection, permissions, and rate limit.' : 'GitHub is unavailable. Retry shortly.');
    return response.json();
  }
  async function pages(req, path, key) {
    const all = [];
    for (let page = 1; page <= 50; page++) {
      const result = await api(req, `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      const items = key ? result[key] : result;
      all.push(...items);
      if (items.length < 100) return all;
    }
    throw fail(413, 'Too many repositories or branches to list. Limit the GitHub App installation selection.');
  }
  async function repositories(req) {
    const installations = await pages(req, '/user/installations', 'installations');
    const result = [];
    for (const install of installations) {
      if (install.suspended_at) continue;
      for (const repo of await pages(req, `/user/installations/${install.id}/repositories`, 'repositories')) {
        result.push({ id: repo.id, full_name: repo.full_name, default_branch: repo.default_branch });
      }
    }
    return result;
  }
  async function access(req, id, write = false) {
    const selected = (await repositories(req)).find(r => String(r.id) === String(id));
    if (!selected) throw fail(403, 'This repository is not selected for your GitHub App installation.');
    const repo = await api(req, `/repos/${selected.full_name}`);
    if (write && (!repo.permissions?.push || repo.archived || repo.disabled)) throw fail(403, 'You do not have permission to publish to this repository.');
    return repo;
  }
  const prefix = repo => `/repos/${repo.full_name}`;
  const head = async (req, repo, branch) => (await api(req, `${prefix(repo)}/git/ref/heads/${encodeURIComponent(branch)}`)).object.sha;
  app.get('/api/github/status', (req, res) => res.set('Cache-Control', 'no-store').json({ configured: Boolean(configured), user: req.session?.user || null, connected: Boolean(req.session?.repositoryGrant?.expires > Date.now()) }));
  app.get('/api/github/connect', route(async (req, res) => {
    const state = crypto.randomBytes(32).toString('base64url'), verifier = crypto.randomBytes(32).toString('base64url');
    req.session.repoOAuth = { state, verifier, expires: Date.now() + 600000, returnTo: safePath(req.query.returnTo), userId: req.session.user.id };
    const params = new URLSearchParams({ client_id: env.GITHUB_APP_CLIENT_ID, redirect_uri: env.GITHUB_APP_CALLBACK_URL, state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    await save(req); res.redirect(`https://github.com/login/oauth/authorize?${params}`);
  }));
  app.get('/api/github/callback', async (req, res) => {
    const flow = req.session?.repoOAuth;
    if (req.session) delete req.session.repoOAuth;
    const returnTo = safePath(flow?.returnTo);
    const redirect = error => res.redirect(`${frontend}${returnTo}${returnTo.includes('?') ? '&' : '?'}github=${error}`);
    try {
      if (req.session) await save(req);
      if (!configured || !flow || flow.expires < Date.now() || flow.state !== req.query.state || typeof req.query.code !== 'string' || req.session.user?.id !== flow.userId) return redirect('cancelled');
      const response = await fetchImpl('https://github.com/login/oauth/access_token', { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: env.GITHUB_APP_CLIENT_ID, client_secret: env.GITHUB_APP_CLIENT_SECRET, redirect_uri: env.GITHUB_APP_CALLBACK_URL, code: req.query.code, code_verifier: flow.verifier }), signal: AbortSignal.timeout(15000) });
      const token = await response.json();
      if (!response.ok || !token.access_token) throw new Error('Token exchange');
      const grant = { token: seal(token.access_token, env.TOKEN_ENCRYPTION_KEY), expires: Date.now() + Math.min(token.expires_in || 28800, 28800) * 1000 };
      const old = req.session.repositoryGrant;
      req.session.repositoryGrant = grant;
      const profile = await api(req, '/user');
      if (`github:${profile.id}` !== req.session.user.id) { req.session.repositoryGrant = old; await save(req); return redirect('account_mismatch'); }
      await save(req); redirect('connected');
    } catch { if (req.session) { delete req.session.repositoryGrant; await save(req).catch(() => {}); } redirect('failed'); }
  });
  app.get('/api/github/install', route(async (_req, res) => {
    res.redirect(`https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG)}/installations/new`);
  }));
  app.post('/api/github/disconnect', route(async (req, res) => { delete req.session.repositoryGrant; await save(req); res.json({ disconnected: true }); }));
  app.get('/api/github/repositories', route(async (req, res) => res.json({ repositories: await repositories(req) })));
  app.get('/api/github/repositories/:id/branches', route(async (req, res) => {
    const repo = await access(req, req.params.id);
    res.json({ branches: (await pages(req, `${prefix(repo)}/branches`)).map(b => b.name) });
  }));
  app.post('/api/github/import', route(async (req, res) => {
    const { repositoryId, branch } = req.body;
    if (typeof branch !== 'string' || !branch || branch.length > 200) throw fail(400, 'Choose a branch.');
    const repo = await access(req, repositoryId);
    const baseSha = await head(req, repo, branch);
    const commit = await api(req, `${prefix(repo)}/git/commits/${baseSha}`);
    const tree = await api(req, `${prefix(repo)}/git/trees/${commit.tree.sha}?recursive=1`);
    if (tree.truncated) throw fail(413, 'This repository is too large to import safely.');
    const files = [], skipped = [], protectedPaths = [];
    for (const item of tree.tree) {
      if (item.type === 'tree') continue;
      if (item.type !== 'blob' || !['100644', '100755'].includes(item.mode) || !supported(item.path) || item.size > 128 * 1024) { skipped.push(item.path); protectedPaths.push(item.path); continue; }
      if (files.length >= MAX_FILES) throw fail(413, 'Repository exceeds 200 supported text files. No files were imported.');
      const blob = await api(req, `${prefix(repo)}/git/blobs/${item.sha}`);
      if (blob.encoding !== 'base64') throw fail(422, 'Unsupported blob encoding.');
      const bytes = Buffer.from(blob.content, 'base64');
      let content;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { skipped.push(item.path); protectedPaths.push(item.path); continue; }
      if (content.includes('\0')) { skipped.push(item.path); protectedPaths.push(item.path); continue; }
      files.push({ path: item.path, content, mode: item.mode });
      validateFiles(files);
    }
    if (!files.length) throw fail(422, 'No supported UTF-8 text files were found.');
    const snapshot = { id: crypto.randomUUID(), repositoryId: repo.id, repository: repo.full_name, branch, baseSha, treeSha: commit.tree.sha, files, protectedPaths, skipped };
    await db.put(snapshot.id, snapshot);
    res.json(snapshot);
  }));
  app.get('/api/github/snapshots/:id', route(async (req, res) => {
    const snapshot = await db.get(req.params.id);
    if (!snapshot) throw fail(404, 'Import snapshot no longer exists.');
    await access(req, snapshot.repositoryId);
    res.json(snapshot);
  }));
  const locks = new Set();
  app.post('/api/github/publish', route(async (req, res) => {
    const { snapshotId, message, branch, files } = req.body;
    if (typeof message !== 'string' || !message.trim() || message.length > 2000) throw fail(400, 'Enter a commit message under 2000 characters.');
    if (typeof branch !== 'string' || !/^coderoom\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,90}$/.test(branch)) throw fail(400, 'Use a new branch named coderoom/name (letters, numbers, hyphens, underscores).');
    validateFiles(files);
    const snapshot = await db.get(snapshotId);
    if (!snapshot) throw fail(404, 'Import snapshot no longer exists.');
    const repo = await access(req, snapshot.repositoryId, true);
    if (branch === snapshot.branch) throw fail(400, 'Choose a new branch, not the imported branch.');
    for (const f of files) if (snapshot.protectedPaths.some(p => p === f.path || p.startsWith(f.path + '/') || f.path.startsWith(p + '/'))) throw fail(400, 'A changed file overlaps a skipped file or submodule.');
    const delta = changes(snapshot.files, files);
    if (!delta.length) throw fail(400, 'There are no changes to publish.');
    const id = crypto.createHash('sha256').update(`${repo.id}:${branch}`).digest('hex');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ snapshotId, message, files: [...files].sort((a,b) => a.path.localeCompare(b.path)), user: req.session.user.id })).digest('hex');
    if (locks.has(id)) throw fail(409, 'Publication is already in progress. Retry shortly.');
    locks.add(id);
    let publication;
    try {
      publication = await db.publication(id);
      if (publication && publication.fingerprint !== fingerprint) throw fail(409, 'This branch belongs to a different publication. Choose a new branch.');
      if (publication?.url) return res.json(publication);
      if (publication && !publication.commit) throw fail(409, 'This publication is still pending or was interrupted. Wait, or choose a new branch to retry.');
      const assertCurrent = async () => {
        const current = await head(req, repo, snapshot.branch);
        if (current !== snapshot.baseSha) throw fail(409, 'The upstream branch changed since import. Your room files are safe. Import the latest branch into a separate room, compare, and reconcile changes before publishing.', { details: { code: 'UPSTREAM_CHANGED', baseSha: snapshot.baseSha, currentSha: current } });
      };
      await assertCurrent();
      if (!publication) {
        try { await db.claim(id, { fingerprint, branch }); }
        catch { throw fail(409, 'This branch is already being published. Retry shortly or choose a new branch.'); }
        const tree = await api(req, `${prefix(repo)}/git/trees`, 'POST', { base_tree: snapshot.treeSha, tree: delta.map(d => ({ path: d.path, mode: snapshot.files.find(f => f.path === d.path)?.mode || '100644', type: 'blob', ...(d.status === 'deleted' ? { sha: null } : { content: d.after }) })) });
        const user = req.session.user;
        const author = { name: user.full_name, email: `${user.id.slice(7)}+${user.username}@users.noreply.github.com` };
        const commit = await api(req, `${prefix(repo)}/git/commits`, 'POST', { message: message.trim(), tree: tree.sha, parents: [snapshot.baseSha], author, committer: author });
        publication = { fingerprint, branch, commit: commit.sha, publisher: user.username, repository: repo.full_name };
        await db.savePublication(id, publication);
      }
      await assertCurrent();
      // Never PATCH a ref or force-push. An existing unrelated branch is a conflict.
      try { await api(req, `${prefix(repo)}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: publication.commit }); }
      catch (e) { if (e.status !== 409 || await head(req, repo, branch) !== publication.commit) throw e; }
      publication.branchCreated = true;
      await db.savePublication(id, publication);
      await assertCurrent();
      const existing = await api(req, `${prefix(repo)}/pulls?state=all&head=${encodeURIComponent(repo.owner.login + ':' + branch)}&base=${encodeURIComponent(snapshot.branch)}`);
      const pr = existing[0] || await api(req, `${prefix(repo)}/pulls`, 'POST', { title: message.trim().split('\n')[0].slice(0, 200), head: branch, base: snapshot.branch, body: `Published from CodeRoom by @${req.session.user.username}. This commit represents the reviewed shared workspace snapshot; collaborators are not automatically attributed as authors.` });
      publication.url = pr.html_url;
      await db.savePublication(id, publication);
      res.json(publication);
    } catch (e) {
      if (publication?.branchCreated) e.details = { ...e.details, branch, commit: publication.commit, partial: true };
      throw e;
    } finally { locks.delete(id); }
  }));
}
module.exports = { installRepositories, supported, validateFiles, changes, seal, unseal };
