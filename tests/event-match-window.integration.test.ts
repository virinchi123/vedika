import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";
import { readMatchWindow } from "../src/event-match-window/event-match-window.service.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  assertSafeTestDatabase,
  authenticateAs,
  setupIntegrationTestLifecycle,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const send = (method: "get" | "put", accessToken: string, body?: object) =>
  api[method]("/event-match-window").set("Authorization", `Bearer ${accessToken}`).send(body);

const readSettings = () => prisma.eventMatchSetting.findMany();

describe("the migration for the Event Match Window", () => {
  it("adds the one row there can be, with 3 months", async () => {
    await assertSafeTestDatabase();
    const migration = await readFile(
      new URL("../prisma/migrations/20270110090000_add_event_match_window/migration.sql", import.meta.url),
      "utf8",
    );
    const scratchSchema = "event_match_window_migration_test";
    const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });
    await client.connect();

    try {
      await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
      await client.query(`CREATE SCHEMA ${scratchSchema}`);
      await client.query(`SET search_path TO ${scratchSchema}`);
      await client.query(migration);

      const readRows = async () => (await client.query(`SELECT "id", "window" FROM "EventMatchSetting"`)).rows;

      assert.deepEqual(await readRows(), [{ id: 1, window: "THREE_MONTHS" }]);

      for (const id of [1, 2]) {
        await assert.rejects(
          client.query(
            `INSERT INTO "EventMatchSetting" ("id", "window", "updatedAt") VALUES ($1, 'ONE_WEEK', now())`,
            [id],
          ),
          { constraint: id === 1 ? "EventMatchSetting_pkey" : "EventMatchSetting_one_row_check" },
        );
      }

      assert.equal((await readRows()).length, 1);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
      await client.end();
    }
  });
});

describe("GET /event-match-window", () => {
  for (const role of ["ADMIN", "MANAGER", "VIEWER"] as const) {
    it(`shows the window to the role ${role}`, async () => {
      const [setting] = await readSettings();
      const response = await send("get", await authenticateAs(role));

      assert.equal(response.status, 200, response.text);
      assert.deepEqual(response.body, {
        eventMatchWindow: { window: "THREE_MONTHS", updatedAt: setting!.updatedAt.toISOString() },
      });
    });
  }
});

describe("PUT /event-match-window", () => {
  it("changes the window for everyone, and the last change wins", async () => {
    const adminToken = await authenticateAs("ADMIN");
    const managerToken = await authenticateAs("MANAGER");
    const viewerToken = await authenticateAs("VIEWER");
    const [before] = await readSettings();

    for (const [accessToken, window] of [
      [adminToken, "ONE_WEEK"],
      [managerToken, "TWO_WEEKS"],
      [adminToken, "ONE_MONTH"],
      [managerToken, "THREE_MONTHS"],
      [adminToken, "SIX_MONTHS"],
      [managerToken, "ONE_YEAR"],
    ] as const) {
      const response = await send("put", accessToken, { window });

      assert.equal(response.status, 200, response.text);
      assert.deepEqual(Object.keys(response.body), ["eventMatchWindow"]);
      assert.deepEqual(Object.keys(response.body.eventMatchWindow).sort(), ["updatedAt", "window"]);
      assert.equal(response.body.eventMatchWindow.window, window);
      assert.ok(new Date(response.body.eventMatchWindow.updatedAt) >= before!.updatedAt);
      assert.deepEqual((await send("get", viewerToken)).body, response.body);
    }

    assert.equal((await readSettings()).length, 1);
  });

  it("refuses an unknown value and keeps the window", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const before = await readSettings();
    const unknownWindow =
      "window must be one of ONE_WEEK, TWO_WEEKS, ONE_MONTH, THREE_MONTHS, SIX_MONTHS, ONE_YEAR.";

    for (const [body, error] of [
      [{}, unknownWindow],
      [{ window: null }, unknownWindow],
      [{ window: 3 }, unknownWindow],
      [{ window: "" }, unknownWindow],
      [{ window: "one_week" }, unknownWindow],
      [{ window: "TWO_YEARS" }, unknownWindow],
      [{ window: ["ONE_WEEK"] }, unknownWindow],
      [[], "body must be an object."],
    ] as const) {
      const response = await send("put", accessToken, body);

      assert.equal(response.status, 400, JSON.stringify(body));
      assert.deepEqual(response.body, { error });
    }

    assert.deepEqual(await readSettings(), before);
  });

  it("is denied to a Viewer", async () => {
    const before = await readSettings();
    const response = await send("put", await authenticateAs("VIEWER"), { window: "ONE_WEEK" });

    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { error: "You are not authorized to perform this action." });
    assert.deepEqual(await readSettings(), before);
  });
});

describe("readMatchWindow", () => {
  it("gives the window as it is now, also inside a transaction", async () => {
    assert.equal(await readMatchWindow(), "THREE_MONTHS");

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.eventMatchSetting.update({ where: { id: 1 }, data: { window: "ONE_MONTH" } });

      assert.equal(await readMatchWindow(transactionClient), "ONE_MONTH");
      assert.equal(await readMatchWindow(), "THREE_MONTHS");
    });

    assert.equal(await readMatchWindow(), "ONE_MONTH");
  });
});
