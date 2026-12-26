export type RehearsalAccess = {
  MATPORT_REHEARSAL_ACCESS_ORIGINS?: string;
  MATPORT_REHEARSAL_ACCESS_CLIENT_ID?: string;
  MATPORT_REHEARSAL_ACCESS_CLIENT_SECRET?: string;
  MATPORT_REHEARSAL_ACCESS_EXPIRES_AT?: string;
};

export class RehearsalAccessConfigurationError extends Error {
  constructor() {
    super('Rehearsal service access is unavailable');
    this.name = 'RehearsalAccessConfigurationError';
  }
}

const isolatedAuthWorker = /^matport-gate-(?:identity|legacy)-20261224\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;

function validOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === 'https:' && isolatedAuthWorker.test(url.hostname);
  } catch { return false; }
}

function accessConfig(env: RehearsalAccess) {
  const origins = env.MATPORT_REHEARSAL_ACCESS_ORIGINS?.trim();
  const id = env.MATPORT_REHEARSAL_ACCESS_CLIENT_ID?.trim();
  const secret = env.MATPORT_REHEARSAL_ACCESS_CLIENT_SECRET?.trim();
  const expires = env.MATPORT_REHEARSAL_ACCESS_EXPIRES_AT?.trim();
  if (!origins && !id && !secret && !expires) return null;
  const remaining = Date.parse(expires ?? '') - Date.now();
  const allowed = (origins ?? '').split(',').map((origin) => origin.trim());
  if (!id || !secret || !Number.isFinite(remaining) || remaining <= 0 || remaining > 30 * 60_000 ||
      !allowed.every(validOrigin)) throw new RehearsalAccessConfigurationError();
  return { id, secret, allowed };
}

export async function rehearsalJwksFetch(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  env: RehearsalAccess,
  send: typeof fetch = fetch,
): Promise<Response> {
  const config = accessConfig(env);
  if (!config) return send(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.delete('cf-access-client-id');
  headers.delete('cf-access-client-secret');
  if (!config.allowed.includes(url.origin) || url.pathname !== '/api/auth/jwks' || url.search || url.hash) {
    return send(input, { ...init, headers });
  }
  headers.set('cf-access-client-id', config.id);
  headers.set('cf-access-client-secret', config.secret);
  return send(input, { ...init, headers, redirect: 'error' });
}
