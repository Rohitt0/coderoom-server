const crypto = require('node:crypto');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');

function safePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\r\n]/.test(value)) return '/';
  const url = new URL(value, 'https://coderoom.invalid');
  if (url.origin !== 'https://coderoom.invalid' || url.pathname.startsWith('//')) return '/';
  for (const key of ['access_token', 'app_id', 'app_base_url', 'functions_version', 'from_url', 'clear_access_token']) url.searchParams.delete(key);
  return url.pathname + url.search;
}

function installGithubAuth(app, env = process.env, { store, fetchImpl = fetch } = {}) {
  const enabled = env.AUTH_PROVIDER === 'github' || env.GITHUB_AUTH_ENABLED === 'true';
  app.get('/api/auth/config', (_req, res) => res.json({ github: enabled }));
  if (!enabled) return;
  for (const key of ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_CALLBACK_URL', 'SESSION_SECRET', 'MONGO_URI', 'FRONTEND_URL']) {
    if (!env[key]) throw new Error(`GitHub login requires ${key}`);
  }
  if (env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must contain at least 32 random characters');
  const frontend = new URL(env.FRONTEND_URL).origin;
  const production = env.NODE_ENV === 'production';
  if (production) app.set('trust proxy', 1);
  app.use(session({
    name: 'coderoom.sid', secret: env.SESSION_SECRET,
    resave: false, saveUninitialized: false,
    store: store || MongoStore.create({ mongoUrl: env.MONGO_URI, collectionName: 'sessions' }),
    cookie: { httpOnly: true, secure: production, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 },
  }));
  app.use('/api/auth', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.get('/api/auth/me', (req, res) => res.json({ user: req.session.user || null }));
  app.get('/api/auth/github', (req, res, next) => {
    const state = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    req.session.oauth = { state, verifier, returnTo: safePath(req.query.returnTo), expires: Date.now() + 600000 };
    const params = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, redirect_uri: env.GITHUB_CALLBACK_URL,
      state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    req.session.save(error => error ? next(error) : res.redirect(`https://github.com/login/oauth/authorize?${params}`));
  });
  app.get('/api/auth/github/callback', async (req, res) => {
    const flow = req.session.oauth;
    delete req.session.oauth;
    const failure = () => res.redirect(`${frontend}/login?error=github&returnTo=${encodeURIComponent(safePath(flow?.returnTo))}`);
    if (!flow || flow.expires < Date.now() || typeof req.query.state !== 'string' || req.query.state !== flow.state || typeof req.query.code !== 'string') return failure();
    try {
      // Consume the state before making any external requests.
      await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
      const tokenResponse = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET,
          code: req.query.code, redirect_uri: env.GITHUB_CALLBACK_URL, code_verifier: flow.verifier }), signal: AbortSignal.timeout(15000),
      });
      const token = await tokenResponse.json();
      if (!tokenResponse.ok || !token.access_token) throw new Error('Token exchange failed');
      const profileResponse = await fetchImpl('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'CodeRoom' }, signal: AbortSignal.timeout(15000),
      });
      const profile = await profileResponse.json();
      if (!profileResponse.ok || !Number.isInteger(profile.id) || !profile.login) throw new Error('Profile unavailable');
      await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
      // Only identity is retained. GitHub tokens never reach the browser or session store.
      req.session.user = { id: `github:${profile.id}`, full_name: profile.name || profile.login, username: profile.login, avatar_url: profile.avatar_url };
      await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
      res.redirect(frontend + flow.returnTo);
    } catch { failure(); }
  });
  app.post('/api/auth/logout', (req, res) => {
    if (req.get('origin') !== frontend) return res.status(403).json({ error: 'Invalid origin' });
    req.session.destroy(error => {
      if (error) return res.status(503).json({ error: 'Could not sign out. Please retry.' });
      res.clearCookie('coderoom.sid', { httpOnly: true, secure: production, sameSite: 'lax' });
      res.sendStatus(204);
    });
  });
}
module.exports = { installGithubAuth, safePath };
