import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseDeletablePath, parseReadablePath, parseUploadPath } from "../src/stored-file/stored-file.paths.js";

const invalid = { statusCode: 400, message: "gcsPath is invalid." };
const unchangeable = { statusCode: 400, message: "This file can't be changed." };
const parsers = { parseReadablePath, parseDeletablePath, parseUploadPath };

const recordings = [
  "call-recordings/incoming/2026/12/29/call-1__9876543210__9123456780.mp3",
  "call-recordings/outgoing/a.mp3",
];
const changeableFiles = [
  "documents/event-1/pdfs/file-1.pdf",
  "documents/event-1/Older menu (పెళ్లి).PDF",
  "documents/service-packages/gold.pdf",
  "walk-ins/event-1/note-1.m4a",
];
// "é" has two bytes, so the text is much shorter than its bytes.
const pathOfBytes = (byteLength: number): string => `documents/${"é".repeat(500)}${"a".repeat(byteLength - 1_010)}`;

describe("paths of stored files", () => {
  for (const path of recordings) {
    it(`lets ${path} be read, but not uploaded or deleted`, () => {
      assert.equal(parseReadablePath(path), path);
      assert.throws(() => parseUploadPath(path), unchangeable);
      assert.throws(() => parseDeletablePath(path), unchangeable);
    });
  }

  for (const path of changeableFiles) {
    it(`lets ${path} be read and deleted`, () => {
      assert.equal(parseReadablePath(path), path);
      assert.equal(parseDeletablePath(path), path);
    });
  }

  it("counts the length in bytes", () => {
    const longest = pathOfBytes(1_024);
    const tooLong = pathOfBytes(1_025);

    assert.equal(Buffer.byteLength(longest), 1_024);
    assert.equal(Buffer.byteLength(tooLong), 1_025);
    assert.ok(tooLong.length < 1_024);
    assert.equal(parseReadablePath(longest), longest);
    assert.throws(() => parseReadablePath(tooLong), invalid);
  });

  for (const [description, value] of [
    ["a folder of recordings that isn't known", "call-recordings/other/a.mp3"],
    ["an empty part", "documents//a.pdf"],
    ["an empty last part", "documents/event-1/"],
    ["an empty first part", "/documents/a.pdf"],
    ["a .. part", "documents/../call-recordings/incoming/a.mp3"],
    ["a . part", "documents/./a.pdf"],
    ["another area", "other/a.pdf"],
    ["an area whose name only starts the same", "documents-old/a.pdf"],
    ["an area in capitals", "Documents/a.pdf"],
    ["an area without a file", "documents"],
    ["a folder of recordings without a file", "call-recordings/incoming"],
    ["a control character", "documents/event-1/a\0.pdf"],
    ["a line break at the end", "documents/event-1/pdfs/a.pdf\n"],
    ["half of a character", "documents/event-1/\ud83d.pdf"],
    ["1,025 bytes", pathOfBytes(1_025)],
    ["an empty text", ""],
    ["a number", 1],
    ["a list", ["documents/a.pdf"]],
    ["nothing", undefined],
  ] as const) {
    it(`refuses ${description}`, () => {
      for (const [name, parse] of Object.entries(parsers)) {
        assert.throws(() => parse(value), invalid, name);
      }
    });
  }
});

describe("paths of uploads", () => {
  for (const folder of ["pdfs", "images", "files", "service-invoices", "payment-proofs", "voice-notes"]) {
    it(`accepts documents/{id}/${folder}/{key}.{ext}`, () => {
      const gcsPath = `documents/Event_1-a/${folder}/Key_1-a.m4a`;

      assert.deepEqual(parseUploadPath(gcsPath), {
        gcsPath,
        extension: "m4a",
        eventBookingId: "Event_1-a",
        isPackageFile: false,
      });
    });
  }

  it("accepts walk-ins/{id}/{key}.{ext}", () => {
    assert.deepEqual(parseUploadPath("walk-ins/event-1/note-1.m4a"), {
      gcsPath: "walk-ins/event-1/note-1.m4a",
      extension: "m4a",
      eventBookingId: "event-1",
      isPackageFile: false,
    });
  });

  it("accepts the files of service packages", () => {
    assert.deepEqual(parseUploadPath("documents/service-packages/gold.pdf"), {
      gcsPath: "documents/service-packages/gold.pdf",
      extension: "pdf",
      eventBookingId: null,
      isPackageFile: true,
    });
  });

  it("refuses other types of files for service packages", () => {
    assert.throws(() => parseUploadPath("documents/service-packages/gold.exe"), {
      statusCode: 400,
      message: "Attachments must be PDF, JPG, PNG, DOC or DOCX files.",
    });
  });

  it("accepts the longest id, key and extension, and nothing longer", () => {
    const id = "a".repeat(128);
    const extension = "b".repeat(15);

    assert.equal(parseUploadPath(`documents/${id}/pdfs/${id}.${extension}`).eventBookingId, id);

    for (const path of [
      `documents/${id}a/pdfs/a.pdf`,
      `documents/event-1/pdfs/${id}a.pdf`,
      `documents/event-1/pdfs/a.${extension}b`,
      `walk-ins/${id}a/a.m4a`,
      `documents/service-packages/${"a".repeat(65)}.pdf`,
    ]) {
      assert.throws(() => parseUploadPath(path), invalid, path);
    }
  });

  for (const path of [
    "documents/event-1/other/a.pdf",
    "documents/event-1/a.pdf",
    "documents/event-1/pdfs/more/a.pdf",
    "documents/event-1/pdfs/a",
    "documents/event-1/pdfs/.pdf",
    "documents/event-1/pdfs/a.PDF",
    "documents/event-1/pdfs/a.b.pdf",
    "documents/event-1/pdfs/a b.pdf",
    "documents/event 1/pdfs/a.pdf",
    "walk-ins/a.m4a",
    "walk-ins/event-1/voice-notes/a.m4a",
  ]) {
    it(`refuses ${path}`, () => {
      assert.throws(() => parseUploadPath(path), invalid);
    });
  }
});
