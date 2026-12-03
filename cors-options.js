function allowedOrigin(origin, env = process.env) {
  if (!origin) return true;
  const configured = (env.FRONTEND_ORIGINS || 'https://coderoom-pied.vercel.app')
    .split(',').map(value => value.trim()).filter(Boolean);
  if (configured.includes(origin)) return true;
  if (env.NODE_ENV === 'production') return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}
module.exports = { allowedOrigin };
