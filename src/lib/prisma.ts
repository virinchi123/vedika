import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "../generated/prisma/client.js";

import { appConfig } from "../config/app.js";
import { databaseConfig } from "../config/database.js";

declare global {
  // Reuse the Prisma client in dev watch mode to avoid exhausting connections.
  var __prisma__: PrismaClient | undefined;
}

export const prisma: PrismaClient =
  globalThis.__prisma__ ??
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: databaseConfig.connectionUrl,
      // Also limits the wait for a free connection when all are busy. The default is to wait forever.
      connectionTimeoutMillis: 10_000,
    }),
    // Production errors are logged by sanitized application boundaries. Prisma's
    // raw error renderer can include query arguments and object-derived values.
    log: appConfig.nodeEnv === "development" ? ["query", "warn", "error"] : [],
  });

if (appConfig.nodeEnv !== "production") {
  globalThis.__prisma__ = prisma;
}
