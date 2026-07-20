import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "../generated/prisma/client.js";

import { appConfig } from "../config/app.js";
import { databaseConfig } from "../config/database.js";
import { buildPostgresConnectionConfig } from "../config/postgres-connection.js";

declare global {
  // Reuse the Prisma client in dev watch mode to avoid exhausting connections.
  var __prisma__: PrismaClient | undefined;
}

export const prisma: PrismaClient =
  globalThis.__prisma__ ??
  new PrismaClient({
    adapter: new PrismaPg(
      // `schema` is a Prisma URL parameter, not a node-postgres one. Set the
      // PostgreSQL search path explicitly so raw queries and migrations/tests
      // cannot silently fall back to another schema. The shared builder strips
      // a URL-level `options` value because node-postgres would apply it last.
      buildPostgresConnectionConfig(databaseConfig.connectionUrl, databaseConfig.schema),
      {
        // Generated Prisma queries also need the adapter-level namespace.
        schema: databaseConfig.schema,
      },
    ),
    log: appConfig.nodeEnv === "development" ? ["query", "warn", "error"] : ["error"],
  });

if (appConfig.nodeEnv !== "production") {
  globalThis.__prisma__ = prisma;
}
