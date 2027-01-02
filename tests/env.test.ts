import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, it } from "node:test";

const argsFor = (code: string): string[] => ["--import", "tsx", "--input-type=module", "--eval", code];

const args = argsFor(
  'const { appConfig } = await import("./src/config/app.ts"); console.log(JSON.stringify(appConfig));',
);

const optionsFor = (environment: Record<string, string>) => ({
  cwd: new URL("..", import.meta.url),
  encoding: "utf8" as const,
  timeout: 20_000,
  env: {
    PATH: process.env.PATH,
    DATABASE_URL: "postgresql://unused@localhost:1/unused",
    JWT_SECRET: "unused",
    ...environment,
  },
});

const readConfig = (environment: Record<string, string>): Record<string, unknown> =>
  JSON.parse(execFileSync(process.execPath, args, optionsFor(environment))) as Record<string, unknown>;

const readTrustProxyHops = (environment: Record<string, string>): unknown => readConfig(environment).trustProxyHops;

describe("TRUST_PROXY_HOPS", () => {
  it("defaults to 1 in production and 0 elsewhere", () => {
    assert.equal(readTrustProxyHops({ NODE_ENV: "production" }), 1);
    assert.equal(readTrustProxyHops({ NODE_ENV: "development" }), 0);
    assert.equal(readTrustProxyHops({}), 0);
  });

  it("uses the value it is given", () => {
    assert.equal(readTrustProxyHops({ NODE_ENV: "production", TRUST_PROXY_HOPS: "0" }), 0);
    assert.equal(readTrustProxyHops({ TRUST_PROXY_HOPS: "2" }), 2);
  });

  it("stops startup unless it is a non-negative integer", () => {
    for (const value of ["", " ", "-1", "1.5", "true", "1e1", "99999999999999999999"]) {
      const { status, stderr } = spawnSync(process.execPath, args, optionsFor({ TRUST_PROXY_HOPS: value }));

      assert.equal(status, 1, value);
      assert.match(stderr, /TRUST_PROXY_HOPS must be a non-negative integer\./, value);
    }
  });
});

describe("the settings for fetching recordings", () => {
  const plivo = { PLIVO_AUTH_ID: "MADE-UP-ID", PLIVO_AUTH_TOKEN: "made-up-token", PLIVO_FETCH_FROM: "2026-12-28" };
  const names = Object.keys(plivo) as (keyof typeof plivo)[];

  const assertStops = (environment: Record<string, string>, message: string): void => {
    const { status, stderr } = spawnSync(process.execPath, args, optionsFor(environment));

    assert.equal(status, 1, stderr);
    assert.ok(stderr.includes(`Error: ${message}\n`), stderr);

    for (const value of Object.values(environment).filter((value) => value !== "")) {
      assert.ok(!stderr.includes(value), "The text holds the value of a setting.");
    }
  };

  it("are null without any of them", () => {
    const config = readConfig({});

    assert.equal(config.plivo, null);
    assert.equal(config.recordingFetchAudience, null);
    assert.equal(config.recordingFetchServiceAccountEmail, null);
  });

  it("start with the first day in India, with or without the scheduler's", () => {
    const expected = { authId: "MADE-UP-ID", authToken: "made-up-token", fetchFrom: "2026-12-27T18:30:00.000Z" };
    const withoutScheduler = readConfig(plivo);
    const complete = readConfig({
      ...plivo,
      RECORDING_FETCH_AUDIENCE: "https://example.run.app/scheduled",
      RECORDING_FETCH_SERVICE_ACCOUNT_EMAIL: "scheduler@example-project.iam.gserviceaccount.com",
    });

    assert.deepEqual(withoutScheduler.plivo, expected);
    assert.equal(withoutScheduler.recordingFetchAudience, null);
    assert.deepEqual(complete.plivo, expected);
    assert.equal(complete.recordingFetchAudience, "https://example.run.app/scheduled");
    assert.equal(
      complete.recordingFetchServiceAccountEmail,
      "scheduler@example-project.iam.gserviceaccount.com",
    );
  });

  it("stop startup when some of the three for Plivo are missing or empty", () => {
    for (const name of names) {
      const others = names.filter((other) => other !== name);

      assertStops({ [name]: plivo[name] }, `${others.join(" and ")} must be set too, to fetch from Plivo.`);
      assertStops({ ...plivo, [name]: "" }, `${name} must be set too, to fetch from Plivo.`);
    }
  });

  it("stop startup when the first day doesn't exist", () => {
    for (const day of ["2026-02-30", "2026-13-01", "28-12-2026", "2026-12-28T10:00:00Z", "yesterday"]) {
      assertStops(
        { ...plivo, PLIVO_FETCH_FROM: day },
        "PLIVO_FETCH_FROM must be a day that exists, written as YYYY-MM-DD.",
      );
    }
  });
});

describe("FILE_BUCKET_NAME", () => {
  const productionName = "vedika-494214.firebasestorage.app";
  const notSet: Record<string, string>[] = [{}, { FILE_BUCKET_NAME: "" }, { FILE_BUCKET_NAME: " " }];
  const readNameArgs = argsFor(
    'const { getFileBucketName } = await import("./src/config/storage.ts"); console.log(getFileBucketName());',
  );
  const readName = (environment: Record<string, string>): string =>
    execFileSync(process.execPath, readNameArgs, optionsFor(environment)).trimEnd();

  it("is used when it is set", () => {
    for (const nodeEnv of ["development", "production", "test"]) {
      assert.equal(readName({ NODE_ENV: nodeEnv, FILE_BUCKET_NAME: "made-up-files" }), "made-up-files", nodeEnv);
    }
  });

  it("has a default in production, and another one in tests", () => {
    for (const environment of notSet) {
      assert.equal(readName({ ...environment, NODE_ENV: "production" }), productionName);
      assert.equal(readName({ ...environment, NODE_ENV: "test" }), "vedika-test-files");
    }
  });

  it("isn't needed to start elsewhere, only to use the storage", () => {
    const useStorageArgs = argsFor(`
      await import("./src/app.ts");
      const { GoogleStoredFileStorage } = await import("./src/stored-file/stored-file.storage.ts");
      const { GoogleRecordingStore } = await import("./src/recording-fetch/recording-store.ts");
      const { GoogleCloudCallRecordStorage } = await import("./src/call-record/call-record-storage.ts");
      const { parseStorageFinalizedEvent } = await import("./src/call-record/call-record-event.validation.ts");
      const event = { bucket: "made-up-files", name: "call-recordings/incoming/a.mp3" };
      const uses = [
        async () => new GoogleStoredFileStorage().find("a.pdf"),
        async () => new GoogleRecordingStore().save({ path: "a.mp3", recordedAt: new Date(), durationMs: null }),
        async () => new GoogleCloudCallRecordStorage().listObjects("").next(),
        async () => parseStorageFinalizedEvent("google.cloud.storage.object.v1.finalized", event),
      ];
      const results = await Promise.allSettled(uses.map((use) => use()));
      console.log(JSON.stringify(results.map(({ status, reason }) => reason?.message ?? status)));
    `);

    for (const environment of [...notSet, { NODE_ENV: "development" }]) {
      // Nothing listens there, so no request can leave this computer.
      const options = optionsFor({ ...environment, STORAGE_EMULATOR_HOST: "http://127.0.0.1:9" });
      const messages: unknown = JSON.parse(execFileSync(process.execPath, useStorageArgs, options));

      assert.deepEqual(messages, Array(4).fill("FILE_BUCKET_NAME must be set to use the file storage."));
    }
  });
});
