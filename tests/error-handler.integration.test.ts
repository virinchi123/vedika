import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { describe, it } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

import pg from "pg";

import { app } from "../src/app.js";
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

  it("answers 4xx to a body it can't decompress, without logging an error", async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    const json = Buffer.from(JSON.stringify({ phoneNumber: "9876543210", password: "password123" }));
    const unsupported = { status: 415, error: "Request body must use a supported content encoding." };
    const corrupt = { status: 400, error: "Request body could not be decompressed." };

    for (const [label, encoding, body, expected] of [
      ["zstd", "zstd", json, unsupported],
      ["unknown", "unknown", json, unsupported],
      ["plain text as gzip", "gzip", json, corrupt],
      ["plain text as deflate", "deflate", json, corrupt],
      ["plain text as brotli", "br", json, corrupt],
      ["truncated gzip", "gzip", gzipSync(json).subarray(0, -10), corrupt],
      ["truncated brotli", "br", brotliCompressSync(json).subarray(0, -5), corrupt],
      ["deflate with an unknown dictionary", "deflate", deflateSync(json, { dictionary: Buffer.from("phone") }), corrupt],
      ["valid gzip", "gzip", gzipSync(json), { status: 401, error: "Invalid sign-in details." }],
    ] as const) {
      const response = await fetch(api.post("/auth/login").url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Encoding": encoding },
        body,
      });

      assert.equal(response.status, expected.status, label);
      assert.deepEqual(await response.json(), { error: expected.error }, label);
    }

    assert.equal(logError.mock.callCount(), 0);
  });

  it("doesn't log an error when the caller hangs up while sending the body", { timeout: 10_000 }, async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    let finishAnswering = (_answer: unknown): void => undefined;
    const answered = new Promise((resolve) => {
      finishAnswering = resolve;
    });
    // Nobody receives this answer, so the test reads it here.
    context.mock.method(app.response, "json", function (this: typeof app.response, body: unknown) {
      finishAnswering([this.statusCode, body]);
      return this;
    });
    const { hostname, port } = new URL(api.post("/auth/login").url);
    const socket = connect(Number(port), hostname);
    await once(socket, "connect");
    socket.write(
      "POST /auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{",
      () => socket.end(),
    );

    assert.deepEqual(await answered, [400, { error: "Request body is incomplete." }]);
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
      // Decompression faults of ours: one outside a request body, and one from running out of memory.
      Object.assign(new Error("private detail"), { code: "Z_DATA_ERROR" }),
      Object.assign(new Error("private detail"), { code: "Z_MEM_ERROR", status: 400 }),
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
