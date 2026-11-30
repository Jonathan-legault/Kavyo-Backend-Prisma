/**
 * Ingestion execution-target guard. Remote access is deliberately limited
 * to Kavyo's approved Railway PostgreSQL proxy and requires explicit opt-in.
 * This does not modify DATABASE_URL or any application connection settings.
 */
const LOCAL_DBS = new Set(['kavyo_phase_b_test','kavyo_install_test','kavyo_dev']);
const RAILWAY_HOST = 'centerbeam.proxy.rlwy.net';
const RAILWAY_PORT = '13008';

export function assertIngestionTarget(connectionString: string): 'local' | 'railway' {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw Error('SAFETY STOP: PostgreSQL connection required');
  }
  const dbName = decodeURIComponent(url.pathname.slice(1));
  const local = ['localhost','127.0.0.1'].includes(url.hostname) && LOCAL_DBS.has(dbName);
  const railway = process.env.KAVYO_INGEST_TARGET === 'railway'
    && url.hostname === RAILWAY_HOST
    && url.port === RAILWAY_PORT
    && dbName === 'railway'
    && url.username === 'postgres';
  if (railway) return 'railway';
  if (local && process.env.KAVYO_INGEST_TARGET !== 'railway') return 'local';
  throw Error('SAFETY STOP: unapproved ingestion database. Railway requires KAVYO_INGEST_TARGET=railway and the approved proxy, port, user, and database.');
}

export function assertConnectedIngestionDb(name: string, target: 'local' | 'railway'): void {
  if (target === 'railway' && name === 'railway') return;
  if (target === 'local' && LOCAL_DBS.has(name)) return;
  throw Error('SAFETY STOP: database identity mismatch');
}
