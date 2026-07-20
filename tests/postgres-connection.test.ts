import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildPostgresConnectionConfig,
  sanitizePostgresConnectionUrl,
} from "../src/config/postgres-connection.js";

describe("PostgreSQL connection configuration", () => {
  it("strips URL-level options without removing legitimate parameters", () => {
    const sanitized = sanitizePostgresConnectionUrl(
      "postgresql://user:password@localhost:5432/vedika_test" +
      "?schema=isolated_test&options=-c%20search_path%3Dpublic&sslmode=require",
    );
    const parsed = new URL(sanitized);

    assert.equal(parsed.searchParams.has("options"), false);
    assert.equal(parsed.searchParams.get("schema"), "isolated_test");
    assert.equal(parsed.searchParams.get("sslmode"), "require");
  });

  it("injects the configured schema after sanitizing conflicting options", () => {
    const config = buildPostgresConnectionConfig(
      "postgresql://user:password@localhost:5432/vedika_test" +
      "?schema=isolated_test&options=-c%20search_path%3Dother_test",
      "isolated_test",
    );

    assert.equal(new URL(config.connectionString).searchParams.has("options"), false);
    assert.equal(config.options, '-c search_path="isolated_test"');
  });
});
