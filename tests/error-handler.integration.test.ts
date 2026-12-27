import assert from "node:assert/strict";
import { describe, it } from "node:test";

import pg from "pg";

import { api, authenticateAs, setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

describe("the error handler", () => {
  it("answers 400 to a badly encoded path, without logging an error", async (context) => {
    const authorization = `Bearer ${await authenticateAs("ADMIN")}`;
    const logError = context.mock.method(console, "error", () => undefined);

    for (const [method, path] of [
      ["delete", "/users/%zz"],
      ["delete", "/role-assignments/vendors/%zz"],
      ["delete", "/role-assignments/staff/VIEWER/%E0%A4"],
      ["get", "/event-bookings/%zz"],
    ] as const) {
      const response = await api[method](path).set("Authorization", authorization);

      assert.equal(response.status, 400, path);
      assert.deepEqual(response.body, { error: "Request path must be correctly encoded." });
    }

    assert.equal(logError.mock.callCount(), 0);
  });

  it("answers 415 to a body in an unsupported charset, without logging an error", async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    const response = await api
      .post("/auth/login")
      .set("Content-Type", "application/json; charset=latin1")
      .send("{}");

    assert.equal(response.status, 415);
    assert.deepEqual(response.body, { error: "Request body must use a supported charset, such as UTF-8." });
    assert.equal(logError.mock.callCount(), 0);
  });

  it("answers 500 to any other error, even one that carries a status, and logs it", async (context) => {
    const authorization = `Bearer ${await authenticateAs("ADMIN")}`;
    const logError = context.mock.method(console, "error", () => undefined);
    const errors = [
      new Error("private detail"),
      new URIError("private detail"),
      Object.assign(new Error("private detail"), { status: 400, statusCode: 400 }),
      Object.assign(new Error("private detail"), { status: 415, type: "other" }),
    ];

    for (const [index, error] of errors.entries()) {
      // Prisma passes an error it doesn't know on unchanged.
      const query = context.mock.method(pg.Pool.prototype, "query", () => Promise.reject(error));
      const response = await api.get("/auth/me").set("Authorization", authorization);
      query.mock.restore();

      assert.equal(response.status, 500);
      assert.deepEqual(response.body, { error: "Internal server error." });
      assert.equal(logError.mock.callCount(), index + 1);
    }

    assert.equal(JSON.stringify(logError.mock.calls.map((call) => call.arguments)).includes("private detail"), false);
  });
});
