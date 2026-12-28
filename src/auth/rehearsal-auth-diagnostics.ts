import { isRehearsalWorkerOrigin, type RehearsalWorkerScope } from './rehearsal-worker-origin';

export type RehearsalAuthDiagnostics = RehearsalWorkerScope & {
  ENVIRONMENT?: string;
  MATPORT_REHEARSAL_AUTH_DIAGNOSTICS?: string;
  MATPORT_REHEARSAL_AUTH_DIAGNOSTICS_EXPIRES_AT?: string;
};

type UnavailableReason = 'configuration' | 'jwks' | 'rate_limiter';

// Only the expiring, isolated history rehearsal may emit these diagnostics.
export function reportRehearsalAuthUnavailable(
  request: Request,
  env: RehearsalAuthDiagnostics,
  reason: UnavailableReason,
  requestId?: string,
): void {
  if (env.ENVIRONMENT !== 'pilot' || env.MATPORT_REHEARSAL_AUTH_DIAGNOSTICS !== 'enabled' ||
      request.method !== 'GET') return;
  const url = new URL(request.url);
  const remaining = Date.parse(env.MATPORT_REHEARSAL_AUTH_DIAGNOSTICS_EXPIRES_AT ?? '') - Date.now();
  if (url.protocol !== 'https:' || url.port || url.pathname !== '/v1/sessions' ||
      !isRehearsalWorkerOrigin(url.origin, ['keiko'], env) ||
      !Number.isFinite(remaining) || remaining <= 0 || remaining > 30 * 60_000) return;

  const ray = request.headers.get('cf-ray');
  const safeRay = ray && /^[a-f0-9]{16}(?:-[a-z]+)?$/i.test(ray) ? ray.split('-')[0].toLowerCase() : undefined;
  const safeRequestId = requestId && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)
    ? requestId : undefined;
  console.warn({
    event: 'rehearsal_auth_unavailable', reason,
    ...(safeRay ? { ray: safeRay } : {}),
    ...(safeRequestId ? { requestId: safeRequestId } : {}),
  });
}
