import { AsyncLocalStorage } from "node:async_hooks";
import pg, { type PoolClient } from "pg";
import { config } from "./config.js";

const { Pool } = pg;
type PgPool = InstanceType<typeof Pool>;

const poolContext = new AsyncLocalStorage<PgPool>();

export type DbUsageTracker = { statements: number; muted: boolean };
const dbUsageContext = new AsyncLocalStorage<DbUsageTracker>();

export function runWithDbUsageTracker<T>(tracker: DbUsageTracker, callback: () => T): T {
  return dbUsageContext.run(tracker, callback);
}

export function getDbUsageStatementCount(): number {
  return dbUsageContext.getStore()?.statements ?? 0;
}

export function withoutDbUsageTracking<T>(callback: () => T): T {
  const tracker = dbUsageContext.getStore();
  if (!tracker) return callback();
  const wasMuted = tracker.muted;
  tracker.muted = true;
  try { return callback(); } finally { tracker.muted = wasMuted; }
}

function countDbStatement(): void {
  const tracker = dbUsageContext.getStore();
  if (tracker && !tracker.muted) tracker.statements += 1;
}

function instrumentClient(client: PoolClient): PoolClient {
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === "query" && typeof value === "function") {
        return (...args: unknown[]) => {
          countDbStatement();
          return (value as (...queryArgs: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
const configuredPoolSize = Number(process.env.PG_POOL_MAX ?? 10);
const maxPoolSize = Number.isFinite(configuredPoolSize)
  ? Math.max(1, Math.min(10, Math.floor(configuredPoolSize)))
  : 10;

function createPoolInstance(): PgPool {
  return new Pool({
    connectionString: config.databaseUrl,
    max: maxPoolSize,
  });
}

// En environnement Node classique, le serveur et les scripts CLI conservent
// un pool partagé. Dans un Worker, chaque requête utilise son propre pool local
// (Hyperdrive mutualise les connexions vers PostgreSQL sous-jacent).
let defaultPool: PgPool | null = null;

function getCurrentPool(): PgPool {
  const scopedPool = poolContext.getStore();
  if (scopedPool) return scopedPool;

  if (process.env.WORKER_RUNTIME === "cloudflare") {
    throw new Error("Accès PostgreSQL hors du contexte d'une requête Cloudflare.");
  }

  if (!defaultPool) defaultPool = createPoolInstance();
  return defaultPool;
}

export async function withFreshPool<T>(callback: () => Promise<T>): Promise<T> {
  const scopedPool = createPoolInstance();
  try {
    return await poolContext.run(scopedPool, callback);
  } finally {
    await scopedPool.end();
  }
}

// Proxy conservant l'interface Pool déjà utilisée par les repositories et
// connect-pg-simple, tout en résolvant le pool correspondant à la requête.
export const pool = new Proxy({} as PgPool, {
  get(_target, property) {
    const currentPool = getCurrentPool();
    const value = Reflect.get(currentPool, property, currentPool) as unknown;
    if (property === "query" && typeof value === "function") {
      return (...args: unknown[]) => {
        countDbStatement();
        return (value as (...queryArgs: unknown[]) => unknown).apply(currentPool, args);
      };
    }
    if (property === "connect" && typeof value === "function") {
      return (...args: unknown[]) => {
        const connect = value as (...connectArgs: unknown[]) => unknown;
        if (typeof args[0] === "function") {
          const callback = args[0] as (error: Error | undefined, client: PoolClient, release: (error?: Error | boolean) => void) => void;
          return connect.call(currentPool, (error: Error | undefined, client: PoolClient, release: (error?: Error | boolean) => void) => {
            callback(error, instrumentClient(client), release);
          });
        }
        return (connect.apply(currentPool, args) as Promise<PoolClient>).then(instrumentClient);
      };
    }
    return typeof value === "function" ? value.bind(currentPool) : value;
  },
});

export async function query<T extends pg.QueryResultRow>(
  text: string,
  values: unknown[] = []
): Promise<T[]> {
  countDbStatement();
  const result = await getCurrentPool().query<T>(text, values);
  return result.rows;
}
