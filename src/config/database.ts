import { runtimeConfig } from "./env.js";
import { sanitizePostgresConnectionUrl } from "./postgres-connection.js";

export const databaseConfig = {
  host: runtimeConfig.database.host,
  port: runtimeConfig.database.port,
  user: runtimeConfig.database.user,
  password: runtimeConfig.database.password,
  database: runtimeConfig.database.database,
  schema: runtimeConfig.database.schema,
  // Keep Prisma CLI and runtime adapters from accepting a URL-level `options`
  // value that can override the configured schema/search path.
  connectionUrl: sanitizePostgresConnectionUrl(runtimeConfig.database.connectionUrl),
} as const;
