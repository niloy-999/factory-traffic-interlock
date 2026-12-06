export interface Config {
  port: number;
  host: string;
  dbPath: string;
  corsOrigins: string[];
  embeddedWorker: boolean;
  sessionTtlMs: number;
  rateLimit: { enabled: boolean; login: number; command: number; telemetry: number };
}

const int = (v: string | undefined, d: number) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : d; };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: int(env.PORT, 3000),
    host: env.HOST ?? '127.0.0.1',
    dbPath: env.DATABASE_PATH ?? './data/traffic.db',
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    embeddedWorker: (env.WORKER_EMBEDDED ?? 'true') !== 'false',
    sessionTtlMs: int(env.SESSION_TTL_MINUTES, 480) * 60_000,
    rateLimit: { enabled: (env.RATE_LIMIT_ENABLED ?? 'true') !== 'false', login: int(env.RATE_LIMIT_LOGIN_PER_MIN, 10), command: int(env.RATE_LIMIT_COMMAND_PER_MIN, 120), telemetry: int(env.RATE_LIMIT_TELEMETRY_PER_MIN, 1200) },
  };
}
