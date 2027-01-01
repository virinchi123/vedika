import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { hasSameExtension, readDocumentName, withRecordedName } from "../src/stored-file/document-name.js";

describe("the name of a document", () => {
  it("is the recorded one, then that of its upload, then that of the stored file", () => {
    const gcsPath = "documents/event-1/pdfs/abc.pdf";
    const uploaded = { gcsPath, labels: { originalName: " Menu.pdf " } };

    assert.equal(readDocumentName(uploaded, "Lunch.pdf"), "Lunch.pdf");
    assert.equal(readDocumentName(uploaded, null), "Menu.pdf");
    assert.equal(readDocumentName({ gcsPath, labels: { originalName: " " } }, null), "abc.pdf");
    assert.equal(readDocumentName({ gcsPath, labels: {} }, null), "abc.pdf");
  });

  it("replaces only the label with the name", () => {
    const labels = { originalName: "Menu.pdf", serviceId: "service-1" };

    assert.deepEqual(withRecordedName(labels, "Lunch.pdf"), { originalName: "Lunch.pdf", serviceId: "service-1" });
    assert.deepEqual(withRecordedName({}, "Lunch.pdf"), { originalName: "Lunch.pdf" });

    for (const unnamed of [null, undefined, ""]) {
      assert.deepEqual(withRecordedName(labels, unnamed), labels);
    }
  });

  it("has the same extension in capitals, and another one when it is added or left out", () => {
    for (const [first, second, isSame] of [
      ["Menu.pdf", "Lunch v1.2.PDF", true],
      ["notes", "More notes", true],
      ["Menu.pdf", "Menu.docx", false],
      ["Menu.pdf", "Menu", false],
      ["notes", "notes.pdf", false],
      ["Menu.pdf", ".pdf", false],
    ] as const) {
      assert.equal(hasSameExtension(first, second), isSame, `${first} and ${second}`);
    }
  });
});
