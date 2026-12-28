import { describe, expect, it, vi } from 'vitest';
import { rehearsalJwksFetch } from '../src/auth/rehearsal-access';

const origin = 'https://matport-gate-identity-20261224.example.workers.dev';
const env = {
  MATPORT_REHEARSAL_ACCESS_ORIGINS: origin,
  MATPORT_REHEARSAL_ACCESS_CLIENT_ID: 'test-id',
  MATPORT_REHEARSAL_ACCESS_CLIENT_SECRET: 'test-secret',
  MATPORT_REHEARSAL_ACCESS_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString(),
};

describe('rehearsal JWKS access', () => {
  it('strips credential headers from a Request sent to an unapproved origin', async () => {
    const send = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    const input = new Request('https://other.example.workers.dev/api/auth/jwks', {
      method: 'POST',
      body: 'test-body',
      headers: {
        'cf-access-client-id': 'incoming-id',
        'cf-access-client-secret': 'incoming-secret',
        'x-test': 'preserved',
      },
    });

    await rehearsalJwksFetch(input, undefined, env, send);
    const [request, options] = vi.mocked(send).mock.calls[0];
    const effective = new Request(request, options);
    expect(effective.headers.has('cf-access-client-id')).toBe(false);
    expect(effective.headers.has('cf-access-client-secret')).toBe(false);
    expect(effective.headers.get('x-test')).toBe('preserved');
    expect(effective.method).toBe('POST');
    expect(await effective.text()).toBe('test-body');
  });

  it('sends service credentials only to the exact isolated JWKS URL', async () => {
    const send = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    await rehearsalJwksFetch(`${origin}/api/auth/jwks`, {}, env, send);
    const calls = vi.mocked(send).mock.calls;
    const options = calls[0][1];
    expect(new Headers(options?.headers).get('cf-access-client-secret')).toBe('test-secret');
    expect(options?.redirect).toBe('error');
    await rehearsalJwksFetch('https://other.example.workers.dev/api/auth/jwks', {}, env, send);
    expect(new Headers(calls[1][1]?.headers).has('cf-access-client-secret')).toBe(false);
    await expect(rehearsalJwksFetch(`${origin}/api/auth/jwks`, {}, {
      ...env, MATPORT_REHEARSAL_ACCESS_EXPIRES_AT: '2000-01-01T00:00:00Z',
    }, send)).rejects.toThrow();
  });
});

it('pins fresh JWKS access to the configured run and Workers account', async () => {
  const fresh = 'https://matport-gate-identity-20261228-1205.scheimann.workers.dev';
  const scoped = { ...env, MATPORT_REHEARSAL_ACCESS_ORIGINS: fresh,
    MATPORT_REHEARSAL_RUN_ID: '20261228-1205', MATPORT_REHEARSAL_WORKERS_SUBDOMAIN: 'scheimann' };
  const send = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
  await rehearsalJwksFetch(fresh + '/api/auth/jwks', {}, scoped, send);
  expect(new Headers(vi.mocked(send).mock.calls[0][1]?.headers).get('cf-access-client-secret')).toBe('test-secret');
  for (const invalid of [fresh.replace('1205', '1206'), fresh.replace('scheimann', 'other'),
    fresh.replace('-identity-', '-data-'), 'https://production.example.test']) {
    await expect(rehearsalJwksFetch(invalid + '/api/auth/jwks', {}, {
      ...scoped, MATPORT_REHEARSAL_ACCESS_ORIGINS: invalid,
    }, send)).rejects.toThrow();
  }
  await expect(rehearsalJwksFetch(fresh + '/api/auth/jwks', {}, {
    ...scoped, MATPORT_REHEARSAL_WORKERS_SUBDOMAIN: '',
  }, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
