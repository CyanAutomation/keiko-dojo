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
