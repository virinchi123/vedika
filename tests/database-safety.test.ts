import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertActiveTestDatabaseTarget,
  assertConfiguredTestDatabaseTarget,
  formatTestDatabaseDestructiveTarget,
} from "../src/config/test-database-safety.js";

describe("test database safety", () => {
  it("requires NODE_ENV=test and an exact database/schema confirmation", () => {
    const database = "vedika_test";
    const schema = "backend_security_test_123";
    const destructiveTarget = formatTestDatabaseDestructiveTarget(database, schema);

    assert.doesNotThrow(() => assertConfiguredTestDatabaseTarget({
      nodeEnv: "test",
      database,
      schema,
      destructiveTarget,
    }));
    assert.throws(() => assertConfiguredTestDatabaseTarget({
      nodeEnv: "development",
      database,
      schema,
      destructiveTarget,
    }), /outside NODE_ENV=test/);
    assert.throws(() => assertConfiguredTestDatabaseTarget({
      nodeEnv: "test",
      database,
      schema,
      destructiveTarget: `${database}/another_test_schema`,
    }), /Set TEST_DATABASE_DESTRUCTIVE_TARGET exactly/);
  });

  it("does not mistake latest or contest for explicit test targets", () => {
    for (const database of ["latest", "contest"]) {
      assert.throws(() => assertConfiguredTestDatabaseTarget({
        nodeEnv: "test",
        database,
        schema: "public",
        destructiveTarget: `${database}/public`,
      }), /standalone test marker/);
    }
  });

  it("requires current_database and current_schema to match exactly", () => {
    const expected = {
      configuredDatabase: "vedika_test",
      configuredSchema: "backend_security_test_123",
    };

    assert.doesNotThrow(() => assertActiveTestDatabaseTarget({
      ...expected,
      activeDatabase: expected.configuredDatabase,
      activeSchema: expected.configuredSchema,
    }));
    assert.throws(() => assertActiveTestDatabaseTarget({
      ...expected,
      activeDatabase: "vedika_test_shadow",
      activeSchema: expected.configuredSchema,
    }), /active target/);
    assert.throws(() => assertActiveTestDatabaseTarget({
      ...expected,
      activeDatabase: expected.configuredDatabase,
      activeSchema: "public",
    }), /active target/);
  });
});
