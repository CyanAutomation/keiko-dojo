import { afterEach, expect, it, vi } from 'vitest';
import { authenticateRequest } from '../src/auth/bearer-auth';
import { authFailureResponse } from '../src/http/auth-errors';
import worker from '../src/index';
import { createTestAuthKeys, createTestToken } from './helpers';

const identity = 'https://matport-gate-identity-20261224.example.workers.dev';
const legacy = 'https://matport-gate-legacy-20261224.example.workers.dev';
const endpoint = 'https://matport-gate-keiko-20261224.example.workers.dev/v1/sessions?limit=100';
const requestId = '01234567-89ab-4cde-8fab-0123456789ab';
const ray = '0123456789abcdef';
const id = 'synthetic-pilot';
type Configuration = Parameters<typeof authenticateRequest>[1];

function config(overrides: Record<string, unknown> = {}): Configuration {
  return {
    ENVIRONMENT: 'pilot', AUTH_ISSUER: legacy, AUTH_JWKS_URL: legacy + '/api/auth/jwks',
    AUTH_AUDIENCE: 'keiko-dojo-api', AUTH_PILOT_ISSUER: identity,
    AUTH_PILOT_JWKS_URL: identity + '/api/auth/jwks', AUTH_PILOT_CANONICAL_ID: id,
    SESSION_READ_LIMITER: { limit: async () => ({ success: true }) },
    MATPORT_REHEARSAL_AUTH_DIAGNOSTICS: 'enabled',
    MATPORT_REHEARSAL_AUTH_DIAGNOSTICS_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  } as unknown as Configuration;
}

function request(token: string, url = endpoint, cfRay = ray + '-SJC') {
  return new Request(url, { headers: { authorization: 'Bearer ' + token, 'cf-ray': cfRay } });
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('distinguishes configuration, JWKS and limiter failures with safe correlated logs', async () => {
  const { privateKey, publicJwk } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = vi.fn(async () => Response.json({ keys: [publicJwk] }));
  vi.stubGlobal('fetch', fetchMock);
  const fail = async (env: Configuration, reason: string) => {
    let failure: unknown;
    try { await authenticateRequest(request(token), env, 'sessions:read', requestId); }
    catch (error) { failure = error; }
    expect(failure).toMatchObject({ kind: 'unavailable' });
    expect(warn).toHaveBeenLastCalledWith({ event: 'rehearsal_auth_unavailable', reason, ray, requestId });
    const response = authFailureResponse(failure as Parameters<typeof authFailureResponse>[0], requestId);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(reason);
  };
  await fail(config({ AUTH_PILOT_JWKS_URL: 'https://wrong.example.test/api/auth/jwks' }), 'configuration');
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await fail(config(), 'jwks');
  await fail(config({ SESSION_READ_LIMITER: { limit: async () => { throw new Error('private detail'); } } }), 'rate_limiter');
  expect(warn).toHaveBeenCalledTimes(3);
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).not.toContain(token);
  expect(logged).not.toContain('private detail');
  expect(logged).not.toContain(identity);
});

it('classifies invalid rehearsal access configuration separately from JWKS transport', async () => {
  const { privateKey } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const send = vi.fn(async () => { throw new Error('must not send'); });
  vi.stubGlobal('fetch', send);
  const env = config({ MATPORT_REHEARSAL_ACCESS_ORIGINS: identity,
    MATPORT_REHEARSAL_ACCESS_CLIENT_ID: 'synthetic-id', MATPORT_REHEARSAL_ACCESS_CLIENT_SECRET: 'synthetic-secret',
    MATPORT_REHEARSAL_ACCESS_EXPIRES_AT: '2000-01-01T00:00:00Z' });
  await expect(authenticateRequest(request(token), env, 'sessions:read', requestId)).rejects.toMatchObject({ kind: 'unavailable' });
  expect(warn).toHaveBeenCalledWith({ event: 'rehearsal_auth_unavailable', reason: 'configuration', ray, requestId });
  expect(send).not.toHaveBeenCalled();
});

it('never logs outside the isolated, unexpired opt-in or for invalid credentials', async () => {
  const { privateKey } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const broken = { AUTH_PILOT_JWKS_URL: 'https://wrong.example.test/api/auth/jwks' };
  for (const [env, url] of [
    [config({ ...broken, MATPORT_REHEARSAL_AUTH_DIAGNOSTICS: undefined }), endpoint],
    [config({ ...broken, ENVIRONMENT: 'production' }), endpoint],
    [config({ ...broken, MATPORT_REHEARSAL_AUTH_DIAGNOSTICS_EXPIRES_AT: '2000-01-01T00:00:00Z' }), endpoint],
    [config({ ...broken, MATPORT_REHEARSAL_AUTH_DIAGNOSTICS_EXPIRES_AT: new Date(Date.now() + 31 * 60_000).toISOString() }), endpoint],
    [config(broken), 'https://production.example.test/v1/sessions'],
    [config(broken), 'https://matport-gate-keiko-20261224.example.workers.dev/v1/backups'],
  ] as const) {
    await expect(authenticateRequest(request(token, url), env, 'sessions:read', requestId)).rejects.toMatchObject({ kind: 'unavailable' });
  }
  await expect(authenticateRequest(request('invalid'), config(), 'sessions:read', requestId)).rejects.toMatchObject({ kind: 'unauthorized' });
  expect(warn).not.toHaveBeenCalled();
});

it('drops malformed correlation identifiers', async () => {
  const { privateKey } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(authenticateRequest(request(token, endpoint, 'sensitive-value'), config({
    AUTH_PILOT_JWKS_URL: 'https://wrong.example.test/api/auth/jwks',
  }), 'sessions:read', 'sensitive-value')).rejects.toMatchObject({ kind: 'unavailable' });
  expect(warn).toHaveBeenCalledWith({ event: 'rehearsal_auth_unavailable', reason: 'configuration' });
});

it('correlates the Worker response with the sanitized history diagnostic', async () => {
  const { privateKey } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const env = config({ AUTH_PILOT_JWKS_URL: 'https://wrong.example.test/api/auth/jwks' });
  const response = await worker.fetch(request(token), env as Env);
  const correlation = response.headers.get('X-Request-Id');
  expect(response.status).toBe(503);
  expect(correlation).not.toBeNull();
  expect(correlation).toMatch(/^[a-f0-9-]{36}$/);
  expect(await response.json()).toMatchObject({ requestId: correlation, error: { code: 'authentication_unavailable' } });
  expect(warn).toHaveBeenCalledWith({ event: 'rehearsal_auth_unavailable', reason: 'configuration', ray, requestId: correlation });
});

it('does not log successful authentication, forbidden scopes or rate limits', async () => {
  const { privateKey, publicJwk } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ keys: [publicJwk] })));
  await expect(authenticateRequest(request(token), config(), 'sessions:read', requestId)).resolves.toEqual({ userId: id });
  await expect(authenticateRequest(request(token), config(), 'sessions:write', requestId)).rejects.toMatchObject({ kind: 'forbidden' });
  await expect(authenticateRequest(request(token), config({ SESSION_READ_LIMITER: { limit: async () => ({ success: false }) } }),
    'sessions:read', requestId)).rejects.toMatchObject({ kind: 'rate_limited' });
  expect(warn).not.toHaveBeenCalled();
});

it('limits fresh history diagnostics to the exact configured Keiko run and account', async () => {
  const { privateKey } = await createTestAuthKeys();
  const token = await createTestToken(privateKey, id, { issuer: identity, scope: 'sessions:read' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const host = 'https://matport-gate-keiko-20261228-1205.scheimann.workers.dev';
  const env = config({ AUTH_PILOT_JWKS_URL: 'https://wrong.example.test/api/auth/jwks',
    MATPORT_REHEARSAL_RUN_ID: '20261228-1205', MATPORT_REHEARSAL_WORKERS_SUBDOMAIN: 'scheimann' });
  await expect(authenticateRequest(request(token, host + '/v1/sessions'), env, 'sessions:read', requestId))
    .rejects.toMatchObject({ kind: 'unavailable' });
  expect(warn).toHaveBeenCalledWith({ event: 'rehearsal_auth_unavailable', reason: 'configuration', ray, requestId });
  warn.mockClear();
  for (const wrong of [host.replace('1205', '1206'), host.replace('scheimann', 'other'),
    host.replace('-keiko-', '-identity-'), host + '.attacker.test']) {
    await expect(authenticateRequest(request(token, wrong + '/v1/sessions'), env, 'sessions:read', requestId))
      .rejects.toMatchObject({ kind: 'unavailable' });
  }
  expect(warn).not.toHaveBeenCalled();
});
