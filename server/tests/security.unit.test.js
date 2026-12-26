import test from 'node:test';
import assert from 'node:assert/strict';

// Set a temporary DATABASE_URL before importing modules that transitively load config/db.js
process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/musicfy_test';
process.env.NODE_ENV = 'test';

const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { extractRawToken, requireAdmin, requireAuthOrSignedStream } = await import('../src/middleware/auth.js');
const { createSignedStreamParams, verifySignedStreamParams } = await import('../src/utils/streamSigner.js');
const { validateAddTrackInput } = await import('../src/validators/playlistValidator.js');
const { validateRegisterInput, validateLoginInput } = await import('../src/validators/authValidator.js');
const { signToken, verifyToken } = await import('../src/utils/jwt.js');
const { seed } = await import('../src/utils/seed.js');
const { normalizeDatabaseUrl } = await import('../src/config/db.js');

const mockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
};

test('normalizeDatabaseUrl throws when empty', () => {
  assert.throws(() => normalizeDatabaseUrl(''), /DATABASE_URL/);
});

test('normalizeDatabaseUrl rewrites Supabase direct host and pooler port', () => {
  const rewritten = normalizeDatabaseUrl('postgresql://postgres:secret@db.abcdefghijkl.supabase.co:5432/postgres');
  assert.match(rewritten, /pooler\.supabase\.com:6543\/postgres\?pgbouncer=true$/);
  const pooler = normalizeDatabaseUrl('postgresql://postgres.abc:secret@aws-0-us-east-2.pooler.supabase.com:5432/postgres');
  assert.match(pooler, /:6543\/postgres\?pgbouncer=true$/);
});

test('errorHandler preserves explicit statusCode and never returns 200', () => {
  const res = mockRes();
  const err = Object.assign(new Error('Not allowed by CORS'), { statusCode: 403 });
  errorHandler(err, { method: 'GET', originalUrl: '/api/test' }, res, () => {});
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'Not allowed by CORS');
});

test('errorHandler masks 500 error messages outside development', () => {
  const res = mockRes();
  errorHandler(new Error('sensitive db stack detail'), { method: 'GET', originalUrl: '/api/test' }, res, () => {});
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'Internal Server Error');
});

test('extractRawToken supports musicfy_session cookie and Bearer header', () => {
  assert.equal(extractRawToken({ cookies: { musicfy_session: 'abc' }, headers: {} }), 'abc');
  assert.equal(extractRawToken({ headers: { cookie: 'foo=1; musicfy_session=xyz%3D; bar=2' } }), 'xyz=');
  assert.equal(extractRawToken({ headers: { authorization: 'Bearer tok123' } }), 'tok123');
  assert.equal(extractRawToken({ headers: {} }), null);
});

test('requireAdmin blocks non-admin and allows ADMIN', () => {
  let nextCalled = false;
  const userRes = mockRes();
  requireAdmin({ user: { id: 'u1', role: 'USER' } }, userRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(userRes.statusCode, 403);

  const adminRes = mockRes();
  requireAdmin({ user: { id: 'a1', role: 'ADMIN' } }, adminRes, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('validateAddTrackInput accepts trackId or track.id and rejects missing/oversized', () => {
  let passed = false;
  const reqA = { body: { track: { id: 'vid123', title: 'Song' } } };
  validateAddTrackInput(reqA, mockRes(), () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(reqA.body.trackId, 'vid123');

  const resBad = mockRes();
  validateAddTrackInput({ body: { trackId: 'a'.repeat(65) } }, resBad, () => {
    throw new Error('should not call next');
  });
  assert.equal(resBad.statusCode, 400);
});

test('validateRegisterInput and validateLoginInput enforce basic constraints', () => {
  const resWeak = mockRes();
  validateRegisterInput({ body: { username: 'alice', email: 'a@b.com', password: '123' } }, resWeak, () => {});
  assert.equal(resWeak.statusCode, 400);
  assert.equal(resWeak.body.error.code, 'INVALID_PASSWORD');

  const resEmptyLogin = mockRes();
  validateLoginInput({ body: { email: '', password: '' } }, resEmptyLogin, () => {});
  assert.equal(resEmptyLogin.statusCode, 400);
});

test('jwt helper rejects missing/short secrets and signs with strong secret', () => {
  const prev = process.env.JWT_SECRET;
  delete process.env.JWT_SECRET;
  assert.throws(() => signToken({ sub: 'u1' }), /JWT_SECRET/);

  process.env.JWT_SECRET = 'short';
  assert.throws(() => signToken({ sub: 'u1' }), /JWT_SECRET/);

  process.env.JWT_SECRET = 'a'.repeat(40);
  const token = signToken({ sub: 'u1' });
  const decoded = verifyToken(token);
  assert.equal(decoded.sub, 'u1');

  if (prev === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = prev;
});

test('seed refuses destructive run in production', async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevFlag = process.env.ALLOW_DESTRUCTIVE_SEED;
  process.env.NODE_ENV = 'production';
  delete process.env.ALLOW_DESTRUCTIVE_SEED;

  await assert.rejects(() => seed(), /Refusing to run destructive seed in production/);

  process.env.NODE_ENV = prevEnv;
  if (prevFlag !== undefined) process.env.ALLOW_DESTRUCTIVE_SEED = prevFlag;
});

test('streamSigner creates valid scoped HMAC URLs and rejects tampering or expiry', () => {
  const prevStream = process.env.STREAM_SIGNING_SECRET;
  const prevJwt = process.env.JWT_SECRET;
  delete process.env.STREAM_SIGNING_SECRET;
  delete process.env.JWT_SECRET;

  assert.throws(() => createSignedStreamParams('fHI8X4OXluQ'), /STREAM_SIGNING_SECRET/);

  process.env.STREAM_SIGNING_SECRET = 's'.repeat(40);
  const { trackId, exp, sig } = createSignedStreamParams('fHI8X4OXluQ', 300);

  assert.equal(verifySignedStreamParams(trackId, exp, sig), true);
  assert.equal(verifySignedStreamParams('OTHER_TRACK', exp, sig), false);
  assert.equal(verifySignedStreamParams(trackId, exp + 1, sig), false);
  assert.equal(verifySignedStreamParams(trackId, exp, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')), false);
  assert.equal(verifySignedStreamParams(trackId, Math.floor(Date.now() / 1000) - 10, sig), false);
  assert.throws(() => createSignedStreamParams('../bad'), /Invalid track ID/);

  if (prevStream === undefined) delete process.env.STREAM_SIGNING_SECRET;
  else process.env.STREAM_SIGNING_SECRET = prevStream;
  if (prevJwt === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = prevJwt;
});

test('requireAuthOrSignedStream allows valid signed query without cookie and rejects invalid sig', async () => {
  const prevStream = process.env.STREAM_SIGNING_SECRET;
  process.env.STREAM_SIGNING_SECRET = 't'.repeat(40);
  const { trackId, exp, sig } = createSignedStreamParams('fHI8X4OXluQ', 300);

  let passed = false;
  const reqOk = { params: { id: trackId }, query: { exp: String(exp), sig }, headers: {}, cookies: {} };
  await requireAuthOrSignedStream(reqOk, mockRes(), () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(reqOk.signedStream, true);

  let rejected = false;
  const resBad = mockRes();
  const reqBad = { params: { id: trackId }, query: { exp: String(exp), sig: 'forged' }, headers: {}, cookies: {} };
  await requireAuthOrSignedStream(reqBad, resBad, () => { rejected = false; });
  if (resBad.statusCode === 401) rejected = true;
  assert.equal(rejected, true);

  if (prevStream === undefined) delete process.env.STREAM_SIGNING_SECRET;
  else process.env.STREAM_SIGNING_SECRET = prevStream;
});
