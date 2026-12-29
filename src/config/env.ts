const encode = (value: string) => encodeURIComponent(value);

const parseNumber = (value: string | undefined, fallback: number): number => {
  if (!value) {
    return fallback;
  }

  const parsedValue = Number(value);

  return Number.isFinite(parsedValue) ? parsedValue : fallback;
};

const parseNonNegativeInteger = (name: string, value: string | undefined, fallback: number): number => {
  if (value === undefined) {
    return fallback;
  }

  const parsedValue = Number(value);

  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsedValue)) {
    throw new Error(`${name} must be a non-negative integer.`);
  }

  return parsedValue;
};

const nodeEnv = process.env.NODE_ENV ?? "development";
const isTestEnvironment = nodeEnv === "test";
const isProductionEnvironment = nodeEnv === "production";

const defaultDatabase = {
  host: "localhost",
  port: 4444,
  user: "vedika",
  password: "event_manager",
  database: "vedika",
  schema: "public",
} as const;

const resolveDatabaseConnectionUrl = (): string => {
  if (isTestEnvironment) {
    if (process.env.TEST_DATABASE_URL) {
      return process.env.TEST_DATABASE_URL;
    }

    const host = process.env.TEST_DATABASE_HOST ?? process.env.DATABASE_HOST ?? defaultDatabase.host;
    const port = parseNumber(process.env.TEST_DATABASE_PORT ?? process.env.DATABASE_PORT, defaultDatabase.port);
    const user = process.env.TEST_DATABASE_USER ?? process.env.DATABASE_USER ?? defaultDatabase.user;
    const password = process.env.TEST_DATABASE_PASSWORD ?? process.env.DATABASE_PASSWORD ?? defaultDatabase.password;
    const database = process.env.TEST_DATABASE_NAME ?? "vedika_test";
    const schema = process.env.TEST_DATABASE_SCHEMA ?? process.env.DATABASE_SCHEMA ?? defaultDatabase.schema;

    return `postgresql://${encode(user)}:${encode(password)}@${host}:${port}/${encode(database)}?schema=${encode(schema)}`;
  }

  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  if (isProductionEnvironment) {
    throw new Error("DATABASE_URL must be set when NODE_ENV=production.");
  }

  const host = process.env.DATABASE_HOST ?? defaultDatabase.host;
  const port = parseNumber(process.env.DATABASE_PORT, defaultDatabase.port);
  const user = process.env.DATABASE_USER ?? defaultDatabase.user;
  const password = process.env.DATABASE_PASSWORD ?? defaultDatabase.password;
  const database = process.env.DATABASE_NAME ?? defaultDatabase.database;
  const schema = process.env.DATABASE_SCHEMA ?? defaultDatabase.schema;

  return `postgresql://${encode(user)}:${encode(password)}@${host}:${port}/${encode(database)}?schema=${encode(schema)}`;
};

const databaseConnectionUrl = resolveDatabaseConnectionUrl();
const parsedDatabaseUrl = new URL(databaseConnectionUrl);

/** The start of a day in India. */
const parseDayInIndia = (name: string, value: string): Date => {
  const startInUtc = new Date(`${value}T00:00:00Z`);

  // A day such as 2026-02-30 becomes one in March.
  if (Number.isNaN(startInUtc.getTime()) || startInUtc.toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} must be a day that exists, written as YYYY-MM-DD.`);
  }

  return new Date(`${value}T00:00:00+05:30`);
};

const resolvePlivo = (): { authId: string; authToken: string; fetchFrom: Date } | null => {
  const { PLIVO_AUTH_ID: authId, PLIVO_AUTH_TOKEN: authToken, PLIVO_FETCH_FROM: fetchFrom } = process.env;

  if (!authId && !authToken && !fetchFrom) {
    return null;
  }

  if (!authId || !authToken || !fetchFrom) {
    const missing = Object.entries({
      PLIVO_AUTH_ID: authId,
      PLIVO_AUTH_TOKEN: authToken,
      PLIVO_FETCH_FROM: fetchFrom,
    }).flatMap(([name, value]) => (value ? [] : [name]));
    throw new Error(`${missing.join(" and ")} must be set too, to fetch from Plivo.`);
  }

  return { authId, authToken, fetchFrom: parseDayInIndia("PLIVO_FETCH_FROM", fetchFrom) };
};

export const runtimeConfig = {
  nodeEnv,
  app: {
    port: parseNumber(process.env.PORT, 3000),
    trustProxyHops: parseNonNegativeInteger(
      "TRUST_PROXY_HOPS",
      process.env.TRUST_PROXY_HOPS,
      isProductionEnvironment ? 1 : 0,
    ),
  },
  database: {
    host: parsedDatabaseUrl.hostname,
    port: parseNumber(parsedDatabaseUrl.port, 5432),
    user: decodeURIComponent(parsedDatabaseUrl.username),
    password: decodeURIComponent(parsedDatabaseUrl.password),
    database: decodeURIComponent(parsedDatabaseUrl.pathname.replace(/^\//, "")),
    schema: parsedDatabaseUrl.searchParams.get("schema") ?? "public",
    connectionUrl: databaseConnectionUrl,
  },
  auth: {
    jwtSecret: process.env.JWT_SECRET ?? (() => {
      if (isProductionEnvironment) {
        throw new Error("JWT_SECRET must be set when NODE_ENV=production.");
      }

      return "c25ae50d0f57bf804ffcfd2de7a15226658f91a4e10d6baa897b18cd2bf48085";
    })(),
    accessTokenTtlMinutes: parseNumber(process.env.ACCESS_TOKEN_TTL_MINUTES, 15),
    refreshTokenTtlDays: parseNumber(process.env.REFRESH_TOKEN_TTL_DAYS, 30),
    rateLimitWindowMs: parseNumber(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitMaxRequests: parseNumber(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS, 10),
  },
  callRecordEvents: {
    audience: process.env.CALL_RECORD_EVENTARC_AUDIENCE ?? null,
    serviceAccountEmail: process.env.CALL_RECORD_EVENTARC_SERVICE_ACCOUNT_EMAIL ?? null,
  },
  plivo: resolvePlivo(),
  recordingFetch: {
    audience: process.env.RECORDING_FETCH_AUDIENCE || null,
    serviceAccountEmail: process.env.RECORDING_FETCH_SERVICE_ACCOUNT_EMAIL || null,
  },
} as const;
