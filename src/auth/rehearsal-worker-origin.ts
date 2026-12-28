export type RehearsalWorkerScope = {
  MATPORT_REHEARSAL_RUN_ID?: string;
  MATPORT_REHEARSAL_WORKERS_SUBDOMAIN?: string;
};

type Role = 'identity' | 'legacy' | 'keiko';
const accountLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isRehearsalWorkerOrigin(origin: string, roles: readonly Role[], env: RehearsalWorkerScope): boolean {
  try {
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== 'https:' || url.port) return false;
    const run = env.MATPORT_REHEARSAL_RUN_ID;
    const account = env.MATPORT_REHEARSAL_WORKERS_SUBDOMAIN;
    if (run === undefined && account === undefined) {
      const match = /^matport-gate-(identity|legacy|keiko)-20261224\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.workers\.dev$/.exec(url.hostname);
      return !!match && roles.some((role) => role === match[1]);
    }
    if (!/^\d{8}-\d{4}$/.test(run ?? '') || !accountLabel.test(account ?? '')) return false;
    return roles.some((role) => origin === `https://matport-gate-${role}-${run}.${account}.workers.dev`);
  } catch { return false; }
}
