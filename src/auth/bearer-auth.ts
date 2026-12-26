import {
  decodeJwt,
  createRemoteJWKSet,
  customFetch,
  errors,
  jwtVerify,
  type JWTPayload,
  type RemoteJWKSetOptions,
} from 'jose';
import { rehearsalJwksFetch, RehearsalAccessConfigurationError, type RehearsalAccess } from './rehearsal-access';
import { reportRehearsalAuthUnavailable, type RehearsalAuthDiagnostics } from './rehearsal-auth-diagnostics';

type RequiredScope =
  | 'sessions:read'
  | 'sessions:write'
  | 'backups:read'
  | 'backups:write'
  | 'github:read'
  | 'github:write';
type AuthenticatedUser = { userId: string };
type AuthFailureKind = 'unauthorized' | 'forbidden' | 'unavailable' | 'rate_limited';
type AuthUnavailableReason = 'configuration' | 'jwks' | 'rate_limiter';

export class AuthFailure extends Error {
  constructor(readonly kind: AuthFailureKind, message: string, readonly diagnosticReason?: AuthUnavailableReason) {
    super(message);
    this.name = 'AuthFailure';
  }
}

const cachedJwks = new WeakMap<object, Map<string, ReturnType<typeof createRemoteJWKSet>>>();

type IssuerPolicy = {
  issuer: string;
  jwksUrl: string;
  audience: string;
  kind: 'legacy' | 'pilot';
  canonicalId?: string;
};

type AuthConfiguration = Pick<Env, 'AUTH_JWKS_URL' | 'AUTH_ISSUER' | 'AUTH_AUDIENCE'> & RehearsalAccess & {
  ENVIRONMENT?: string;
  AUTH_PILOT_ISSUER?: string;
  AUTH_PILOT_JWKS_URL?: string;
  AUTH_PILOT_CANONICAL_ID?: string;
};

class JwksFetchFailure extends Error {
  constructor() {
    super('Remote JWKS fetch failed');
    this.name = 'JwksFetchFailure';
  }
}

function readRequiredConfig(value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
  }
  return normalized;
}

function remoteJwks(urlText: string, env: AuthConfiguration) {
  let cache = cachedJwks.get(env);
  if (!cache) {
    cache = new Map();
    cachedJwks.set(env, cache);
  }
  const existing = cache.get(urlText);
  if (existing) return existing;

  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
  }
  const isLocalHttp =
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !isLocalHttp) {
    throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
  }

  const options: RemoteJWKSetOptions = {
    timeoutDuration: 5000,
    [customFetch]: async (url, requestOptions) => {
      try {
        return await rehearsalJwksFetch(url, requestOptions, env);
      } catch (error) {
        if (error instanceof RehearsalAccessConfigurationError) {
          throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
        }
        throw new JwksFetchFailure();
      }
    },
  };
  const remote = createRemoteJWKSet(url, options);
  cache.set(urlText, remote);
  return remote;
}

function isJwksUnavailable(error: unknown): boolean {
  return (
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid ||
    (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC') ||
    error instanceof JwksFetchFailure
  );
}

function hasValidIdentity(
  payload: JWTPayload
): payload is JWTPayload & { sub: string; appUserId: string } {
  const appUserId = payload.appUserId;
  return !(
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    typeof appUserId !== 'string' ||
    appUserId.length === 0 ||
    payload.sub !== appUserId
  );
}

function hasValidLifetime(payload: JWTPayload): boolean {
  return !(
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number' ||
    payload.exp <= payload.iat ||
    payload.exp - payload.iat > 300
  );
}

function hasRequiredScope(payload: JWTPayload, requiredScope: RequiredScope): boolean {
  if (typeof payload.scope !== 'string') return false;
  const scopes = new Set(payload.scope.split(/\s+/).filter(Boolean));
  return scopes.has(requiredScope);
}

function hasExactAudience(payload: JWTPayload, expected: string): boolean {
  return typeof payload.aud === 'string'
    ? payload.aud === expected
    : Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === expected;
}

function exactIssuerOrigin(value: string, environment: string | undefined): boolean {
  try {
    const url = new URL(value);
    return url.origin === value && isAllowedIssuerProtocol(url, environment) && isCleanRootUrl(url);
  } catch {
    return false;
  }
}

function isAllowedIssuerProtocol(url: URL, environment: string | undefined): boolean {
  if (url.protocol === 'https:') return true;
  return environment === 'local' && url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function isCleanRootUrl(url: URL): boolean {
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.pathname === '/' || url.pathname === '');
}

function pilotPolicy(env: AuthConfiguration): IssuerPolicy | null {
  const issuer = env.AUTH_PILOT_ISSUER?.trim();
  const jwksUrl = env.AUTH_PILOT_JWKS_URL?.trim();
  const canonicalId = env.AUTH_PILOT_CANONICAL_ID?.trim();
  if (!hasPilotSetting(issuer, jwksUrl, canonicalId)) return null;
  if (!issuer || !jwksUrl || !canonicalId) {
    throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
  }
  if (!isValidPilotPolicy(issuer, jwksUrl, canonicalId, env.ENVIRONMENT)) {
    throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
  }
  return { issuer, jwksUrl, audience: 'keiko-dojo-api', kind: 'pilot', canonicalId };
}

function hasPilotSetting(issuer: string | undefined, jwksUrl: string | undefined, canonicalId: string | undefined): boolean {
  return Boolean(issuer || jwksUrl || canonicalId);
}

function isValidPilotPolicy(
  issuer: string,
  jwksUrl: string,
  canonicalId: string,
  environment: string | undefined,
): boolean {
  return exactIssuerOrigin(issuer, environment) && isCanonicalId(canonicalId) &&
    isPilotJwksUrl(jwksUrl, issuer, environment);
}

function isCanonicalId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,255}$/.test(value);
}

function isPilotJwksUrl(value: string, issuer: string, environment: string | undefined): boolean {
  let jwks: URL;
  try {
    jwks = new URL(value);
  } catch {
    return false;
  }
  return jwks.origin === issuer && jwks.pathname === '/api/auth/jwks' &&
    isAllowedIssuerProtocol(jwks, environment) && !jwks.search && !jwks.hash && !jwks.username && !jwks.password;
}

function issuerPolicy(token: string, env: AuthConfiguration): IssuerPolicy {
  const legacy: IssuerPolicy = {
    issuer: readRequiredConfig(env.AUTH_ISSUER),
    jwksUrl: readRequiredConfig(env.AUTH_JWKS_URL),
    audience: readRequiredConfig(env.AUTH_AUDIENCE),
    kind: 'legacy',
  };
  if (legacy.audience !== 'keiko-dojo-api') {
    throw new AuthFailure('unavailable', 'Authentication is unavailable', 'configuration');
  }
  let tokenIssuer: unknown;
  try {
    tokenIssuer = decodeJwt(token).iss;
  } catch {
    throw new AuthFailure('unauthorized', 'Invalid access token');
  }
  const pilot = pilotPolicy(env);
  if (typeof tokenIssuer !== 'string') {
    throw new AuthFailure('unauthorized', 'Invalid access token');
  }
  if (tokenIssuer === legacy.issuer) return legacy;
  if (pilot && tokenIssuer === pilot.issuer && pilot.issuer !== legacy.issuer) return pilot;
  throw new AuthFailure('unauthorized', 'Invalid access token');
}

function validatePayload(
  payload: JWTPayload,
  requiredScope: RequiredScope,
  policy: IssuerPolicy,
  pilotCanonicalId?: string,
): AuthenticatedUser {
  if (!hasValidBasePayload(payload, policy)) {
    throw new AuthFailure('unauthorized', 'Invalid access token');
  }
  if (!hasRequiredScope(payload, requiredScope)) {
    throw new AuthFailure('forbidden', 'The token does not grant this operation');
  }

  validatePolicySubject(payload, requiredScope, policy, pilotCanonicalId);

  return { userId: payload.sub };
}

function hasValidBasePayload(
  payload: JWTPayload,
  policy: IssuerPolicy,
): payload is JWTPayload & { sub: string; appUserId: string } {
  return hasValidIdentity(payload) && hasValidLifetime(payload) &&
    hasExactAudience(payload, policy.audience) && typeof payload.scope === 'string';
}

function validatePolicySubject(
  payload: JWTPayload,
  requiredScope: RequiredScope,
  policy: IssuerPolicy,
  pilotCanonicalId?: string,
): void {
  if (policy.kind === 'pilot' && !isPilotReadToken(payload, requiredScope, policy)) {
    throw new AuthFailure('unauthorized', 'Invalid access token');
  }
  if (policy.kind === 'legacy' && pilotCanonicalId === payload.sub) {
    throw new AuthFailure('unauthorized', 'Invalid access token');
  }
}

function isPilotReadToken(
  payload: JWTPayload,
  requiredScope: RequiredScope,
  policy: IssuerPolicy,
): boolean {
  return requiredScope === 'sessions:read' && payload.sub === policy.canonicalId &&
    payload.scope === 'sessions:read';
}

export async function authenticateRequest(
  request: Request,
  env: Pick<Env, 'AUTH_JWKS_URL' | 'AUTH_ISSUER' | 'AUTH_AUDIENCE' | 'SESSION_READ_LIMITER' | 'SESSION_WRITE_LIMITER' | 'BACKUP_WRITE_LIMITER' | 'ENVIRONMENT'> & RehearsalAccess & {
    AUTH_PILOT_ISSUER?: string;
    AUTH_PILOT_JWKS_URL?: string;
    AUTH_PILOT_CANONICAL_ID?: string;
  } & RehearsalAuthDiagnostics,
  requiredScope: RequiredScope,
  requestId?: string
): Promise<AuthenticatedUser> {
  try {
    const token = readBearerToken(request);
    const policy = issuerPolicy(token, env);
    const payload = await verifyAccessToken(token, policy, env);
    const principal = validatePayload(payload, requiredScope, policy, env.AUTH_PILOT_CANONICAL_ID);
    if (isLocalEnvironment(env.ENVIRONMENT)) return principal;
    await enforceRateLimit(principal.userId, limiterForScope(requiredScope, env));
    return principal;
  } catch (error) {
    if (error instanceof AuthFailure && error.kind === 'unavailable' && error.diagnosticReason) {
      reportRehearsalAuthUnavailable(request, env, error.diagnosticReason, requestId);
    }
    throw error;
  }
}

function readBearerToken(request: Request): string {
  const authorization = request.headers.get('authorization');
  const match = authorization?.match(/^Bearer ([A-Za-z0-9._~-]+)$/i);
  if (!match || match[1].length > 8192) {
    throw new AuthFailure('unauthorized', 'Authentication required');
  }
  return match[1];
}

async function verifyAccessToken(
  token: string,
  policy: IssuerPolicy,
  env: AuthConfiguration,
): Promise<JWTPayload> {
  try {
    const verified = await jwtVerify(token, remoteJwks(policy.jwksUrl, env), {
      algorithms: ['EdDSA'],
      issuer: policy.issuer,
      audience: policy.audience,
      maxTokenAge: '5m',
      clockTolerance: 5,
    });
    return verified.payload;
  } catch (error) {
    if (error instanceof AuthFailure) throw error;
    if (isJwksUnavailable(error)) {
      throw new AuthFailure('unavailable', 'Authentication service unavailable', 'jwks');
    }
    throw new AuthFailure('unauthorized', 'Invalid access token');
  }
}

function isLocalEnvironment(environment: string | undefined): boolean {
  return environment === 'local' || environment === 'test';
}

function limiterForScope(
  requiredScope: RequiredScope,
  env: Pick<Env, 'SESSION_READ_LIMITER' | 'SESSION_WRITE_LIMITER' | 'BACKUP_WRITE_LIMITER'>
) {
  return requiredScope === 'sessions:read' || requiredScope === 'backups:read' || requiredScope === 'github:read'
    ? env.SESSION_READ_LIMITER
    : requiredScope === 'sessions:write'
      ? env.SESSION_WRITE_LIMITER
      : env.BACKUP_WRITE_LIMITER;
}

async function enforceRateLimit(userId: string, limiter: RateLimit): Promise<void> {
  try {
    const result = await limiter.limit({ key: userId });
    if (!result.success) {
      throw new AuthFailure('rate_limited', 'Too many requests');
    }
  } catch (error) {
    if (error instanceof AuthFailure) throw error;
    throw new AuthFailure('unavailable', 'Rate limiting is unavailable', 'rate_limiter');
  }
}
