import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";

import { getFileBucketName } from "../src/config/storage.js";
import { removeDownloadTokens } from "../src/stored-file/remove-download-tokens.js";
import { GoogleStoredFileStorage } from "../src/stored-file/stored-file.storage.js";
import { connectToFakeGoogleStorage, startFakeGoogleStorage, type FakeGoogleStorage } from "./fake-google-storage.js";

const fileBucketName = getFileBucketName();
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const withoutToken = "documents/event-1/pdfs/file-1.pdf";
const withToken = ["call-recordings/incoming/call-1.m4a", "documents/event-1/pdfs/file-2.pdf", "other/a.pdf"];

let google: FakeGoogleStorage;

const readLabels = (path: string) => google.getObject(fileBucketName, path)?.metadata;
const readPathsWithToken = () => withToken.filter((path) => readLabels(path)?.firebaseStorageDownloadTokens);
const readChangedPaths = () =>
  [withoutToken, ...withToken].filter((path) => google.getObject(fileBucketName, path)?.metageneration !== "1");

before(async () => {
  google = await startFakeGoogleStorage(0);
});

after(() => google.close());

beforeEach(() => {
  google.reset();
  google.addObject(fileBucketName, withoutToken, { metadata: { originalName: "Menu.pdf" } });
  for (const path of withToken) {
    google.addObject(fileBucketName, path, {
      metadata: { originalName: "Menu.pdf", firebaseStorageDownloadTokens: "token" },
    });
  }
});

describe("removeDownloadTokens", () => {
  let storage: GoogleStoredFileStorage;

  beforeEach(() => {
    storage = new GoogleStoredFileStorage(connectToFakeGoogleStorage(google, privateKey));
  });

  it("only counts unless it is told to apply", async () => {
    assert.deepEqual(await removeDownloadTokens(storage, { apply: false }), {
      checked: 4,
      withToken: 3,
      removed: 0,
      failed: 0,
    });
    assert.deepEqual(readChangedPaths(), []);
  });

  it("removes the tokens in the whole bucket, changes nothing else, and then finds none", async () => {
    assert.deepEqual(await removeDownloadTokens(storage, { apply: true }), {
      checked: 4,
      withToken: 3,
      removed: 3,
      failed: 0,
    });
    assert.deepEqual(readChangedPaths(), withToken);
    for (const path of withToken) {
      assert.deepEqual(readLabels(path), { originalName: "Menu.pdf" });
    }

    assert.deepEqual(await removeDownloadTokens(storage, { apply: true }), {
      checked: 4,
      withToken: 0,
      removed: 0,
      failed: 0,
    });
  });

  it("counts a file that fails and goes on with the others", async () => {
    google.failNextApiRequest(403, "PATCH");

    assert.deepEqual(await removeDownloadTokens(storage, { apply: true }), {
      checked: 4,
      withToken: 3,
      removed: 2,
      failed: 1,
    });
    assert.deepEqual(readPathsWithToken(), withToken.slice(0, 1));
  });

  it("fails when the files can't be listed", async () => {
    google.failNextApiRequest(403);

    await assert.rejects(removeDownloadTokens(storage, { apply: true }), { code: 403 });
  });
});

describe("the remove-download-tokens command", () => {
  // Runs as in production, without the server's settings. The fake is in this process, so the command can't block it.
  const runCommand = (args: string[], environment: Record<string, string> = {}) =>
    new Promise<{ status: unknown; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ["--import", "tsx", "src/commands/remove-download-tokens.ts", ...args],
        {
          cwd: new URL("..", import.meta.url),
          timeout: 20_000,
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "production",
            FILE_BUCKET_NAME: fileBucketName,
            STORAGE_EMULATOR_HOST: google.url,
            ...environment,
          },
        },
        (error, stdout, stderr) => resolve({ status: error === null ? 0 : error.code, stdout, stderr }),
      );
    });

  it("only counts without --confirm", async () => {
    assert.deepEqual(await runCommand([]), {
      status: 0,
      stdout: "Checked: 4. With token: 3. Removed: 0. Failed: 0.\n",
      stderr: "",
    });
    assert.deepEqual(readChangedPaths(), []);
  });

  it("removes the tokens with --confirm", async () => {
    assert.deepEqual(await runCommand(["--confirm"]), {
      status: 0,
      stdout: "Checked: 4. With token: 3. Removed: 3. Failed: 0.\n",
      stderr: "",
    });
    assert.deepEqual(readPathsWithToken(), []);
  });

  it("ends with code 1 if a file failed, and prints only the numbers", async () => {
    google.failNextApiRequest(403, "PATCH");

    assert.deepEqual(await runCommand(["--confirm"]), {
      status: 1,
      stdout: "Checked: 4. With token: 3. Removed: 2. Failed: 1.\n",
      stderr: "",
    });
  });

  it("refuses any other argument", async () => {
    for (const args of [["--apply"], ["confirm"], [""], ["--confirm", "--confirm"], ["--confirm", "documents/"]]) {
      assert.deepEqual(
        await runCommand(args),
        { status: 1, stdout: "", stderr: "Use: no argument to count, or --confirm to remove.\n" },
        args.join(" "),
      );
    }
    assert.deepEqual(google.apiRequests, []);
  });

  it("gives only the code when storage can't be reached", async () => {
    google.failNextApiRequest(403);

    assert.deepEqual(await runCommand(["--confirm"]), {
      status: 1,
      stdout: "",
      stderr: "File storage could not be reached. Error code: 403.\n",
    });
  });

  it("names the setting that is missing outside production", async () => {
    assert.deepEqual(await runCommand(["--confirm"], { NODE_ENV: "development", FILE_BUCKET_NAME: "" }), {
      status: 1,
      stdout: "",
      stderr: "File storage could not be reached. Error code: ERR_FILE_BUCKET_NAME_NOT_SET.\n",
    });
    assert.deepEqual(google.apiRequests, []);
  });
});
