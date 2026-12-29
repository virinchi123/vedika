import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { packLabels, unpackLabels } from "../src/stored-file/stored-file.labels.js";

const pack = (value: string): string => Buffer.from(value).toString("base64url");

describe("stored file labels", () => {
  it("returns packed labels unchanged, in any script", () => {
    const labels = { originalName: "పెళ్లి कार्ड 📄.pdf", documentKind: "document" };
    const packed = packLabels(labels);

    assert.match(packed, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(unpackLabels({ vedika: packed }), labels);
  });

  it("returns old separate labels as they are", () => {
    const labels = { eventBookingId: "event-1", originalName: "Menu.pdf" };

    assert.deepEqual(unpackLabels(labels), labels);
  });

  it("prefers a separate label to a packed one", () => {
    assert.deepEqual(
      unpackLabels({
        vedika: packLabels({ originalName: "note.m4a", eventBookingId: "walk-in" }),
        eventBookingId: "event-1",
      }),
      { originalName: "note.m4a", eventBookingId: "event-1" },
    );
  });

  it("never returns the download token or the packed label", () => {
    assert.deepEqual(
      unpackLabels({
        vedika: packLabels({ originalName: "a.pdf", firebaseStorageDownloadTokens: "packed", vedika: "nested" }),
        firebaseStorageDownloadTokens: "separate",
      }),
      { originalName: "a.pdf" },
    );
  });

  it("ignores a packed label that can't be read", () => {
    for (const vedika of ["not packed", pack("{"), pack("null"), pack('["a"]'), pack('"text"'), 5, null]) {
      assert.deepEqual(unpackLabels({ vedika, originalName: "a.pdf" }), { originalName: "a.pdf" });
    }
  });

  it("ignores values that aren't texts", () => {
    assert.deepEqual(unpackLabels({ vedika: pack('{"a":1,"b":"text"}'), c: true, d: null }), { b: "text" });
  });

  it("returns nothing for a file without labels", () => {
    assert.deepEqual(unpackLabels(undefined), {});
  });
});
