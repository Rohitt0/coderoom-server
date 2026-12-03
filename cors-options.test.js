const test = require('node:test');
const assert = require('node:assert/strict');
const { allowedOrigin } = require('./cors-options');
test('local development supports localhost and loopback preview ports', () => {
  for (const origin of ['http://localhost:5173','http://127.0.0.1:5174','http://127.0.0.1:5175']) assert.equal(allowedOrigin(origin,{}),true);
  assert.equal(allowedOrigin('http://localhost.attacker.example:5174',{}),false);
});
test('production allows only explicitly configured frontends', () => {
  const env={NODE_ENV:'production',FRONTEND_ORIGINS:'https://example.com'};
  assert.equal(allowedOrigin('https://example.com',env),true);
  assert.equal(allowedOrigin('http://localhost:5174',env),false);
  assert.equal(allowedOrigin('https://other.example',env),false);
});
