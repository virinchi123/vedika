import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StoredObject } from "../src/stored-file/stored-file.storage.js";
import { canHoldRemovedFile, hasSettled, isUnsavedUpload } from "../src/stored-file/unused-file-rules.js";

const now = Date.parse("2026-12-30T10:00:00.000Z");
const document = "documents/event-1/pdfs/menu.pdf";
const packageFile = "documents/service-packages/menu.pdf";

const file = (
  gcsPath: string,
  labels: Record<string, string> = {},
  createdAt = "2026-12-29T10:00:00.000Z",
): StoredObject => ({
  gcsPath,
  labels,
  createdAt,
  sizeInBytes: 5,
  contentType: null,
  generation: "1",
  metageneration: "1",
  hasDownloadToken: false,
});

// Whatever their labels say.
const neverUnused = [
  "call-recordings/incoming/2026/12/29/call-1.mp3",
  "walk-ins/event-1/note-1.m4a",
  "documents/event-1/voice-notes/note-1.m4a",
  "other/menu.pdf",
];

describe("canHoldRemovedFile", () => {
  it("accepts the documents of events and the folder of the packages only", () => {
    assert.deepEqual([document, packageFile, ...neverUnused].filter(canHoldRemovedFile), [document, packageFile]);
  });
});

describe("isUnsavedUpload", () => {
  it("accepts an event's document only with the draft label", () => {
    assert.equal(isUnsavedUpload(file(document, { state: "draft" })), true);

    const otherLabels: Record<string, string>[] = [{}, { state: "saved" }, { documentKind: "document" }];
    for (const labels of otherLabels) {
      assert.equal(isUnsavedUpload(file(document, labels)), false, JSON.stringify(labels));
    }
  });

  it("accepts a package file with any labels", () => {
    assert.equal(isUnsavedUpload(file(packageFile)), true);
  });

  it("accepts no recording and no voice note, also with the draft label", () => {
    assert.deepEqual(neverUnused.filter((path) => isUnsavedUpload(file(path, { state: "draft" }))), []);
    assert.equal(isUnsavedUpload(file(document, { state: "draft", documentKind: "voice-note" })), false);
  });
});

describe("hasSettled", () => {
  it("is true from one day after the upload", () => {
    assert.equal(hasSettled(file(document), now), true);
    assert.equal(hasSettled(file(document, {}, "2026-12-29T10:00:00.001Z"), now), false);
  });

  it("is true from one day after the document was last brought back", () => {
    const createdAt = "2026-12-01T10:00:00.000Z";

    assert.equal(hasSettled(file(document, { restoredAt: "2026-12-29T10:00:00.000Z" }, createdAt), now), true);
    assert.equal(hasSettled(file(document, { restoredAt: "2026-12-29T10:00:00.001Z" }, createdAt), now), false);
  });
});
