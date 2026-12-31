import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toIndianNumber, toRecordingObject } from "../src/recording-fetch/recording-object.js";
import type { SourceRecording } from "../src/recording-fetch/recording-source.js";

const customer = "9876500001";
const own = "9876500002";
const otherOwn = "9876500003";
const ownNumbers = new Set([own, otherOwn]);

const createRecording = (fields: Partial<SourceRecording> = {}): SourceRecording => ({
  id: "recording-1",
  callId: "call-uuid-1",
  from: `91${customer}`,
  to: `91${own}`,
  format: "mp3",
  startedAt: new Date("2026-12-29T14:30:00+05:30"),
  durationMs: 60_000,
  audioUrl: "https://media.plivo.com/recording-1.mp3",
  ...fields,
});

const convert = (fields: Partial<SourceRecording> = {}) => toRecordingObject(createRecording(fields), ownNumbers);

const getPath = (fields: Partial<SourceRecording>): string => {
  const object = convert(fields);
  assert.ok("path" in object, JSON.stringify(object));
  return object.path;
};

describe("the file of a recording", () => {
  it("is incoming for a call to an own number, and has the recording's id, start time and length", () => {
    const startedAt = new Date("2026-12-29T14:30:15.250+05:30");

    assert.deepEqual(convert({ startedAt, durationMs: 75_250 }), {
      callId: "recording-1",
      path: `call-recordings/incoming/2026/12/29/recording-1__${customer}__${own}.mp3`,
      recordedAt: startedAt,
      durationMs: 75_250,
    });
  });

  for (const durationMs of [null, 0, 2 ** 31]) {
    it(`has no length when the provider gives ${durationMs}`, () => {
      const object = convert({ durationMs });

      assert.ok("path" in object);
      assert.equal(object.durationMs, null);
    });
  }

  it("is outgoing for a call from an own number", () => {
    assert.equal(
      getPath({ from: `91${own}`, to: `91${customer}` }),
      `call-recordings/outgoing/2026/12/29/recording-1__${own}__${customer}.mp3`,
    );
  });

  it("ends in wav for a wav recording", () => {
    assert.equal(
      getPath({ format: "wav" }),
      `call-recordings/incoming/2026/12/29/recording-1__${customer}__${own}.wav`,
    );
  });

  for (const { startedAt, folder, description } of [
    { startedAt: "2026-12-29T18:20:00Z", folder: "2026/12/29", description: "29 December 23:50" },
    { startedAt: "2026-12-29T18:40:00Z", folder: "2026/12/30", description: "30 December 00:10" },
    { startedAt: "2026-12-31T18:30:00Z", folder: "2027/01/01", description: "1 January 00:00" },
  ]) {
    it(`is in the folder ${folder} for a call at ${description} in India`, () => {
      assert.equal(
        getPath({ startedAt: new Date(startedAt) }),
        `call-recordings/incoming/${folder}/recording-1__${customer}__${own}.mp3`,
      );
    });
  }

  for (const id of ["a", "0f3b1c2d-1111-4222-8333-ABCDEF012345", "a".repeat(64)]) {
    it(`can have the id ${id}`, () => {
      assert.equal(getPath({ id }), `call-recordings/incoming/2026/12/29/${id}__${customer}__${own}.mp3`);
    });
  }
});

describe("a skipped recording", () => {
  for (const id of ["", "a".repeat(65), "a_b", "a__b", "a/b", "../a", "a.b", "a b", "a\n", "é"]) {
    it(`has the id ${JSON.stringify(id)}`, () => {
      assert.deepEqual(convert({ id }), { skipped: "invalid_id" });
    });
  }

  for (const format of ["", "ogg", "m4a", "mp3/x", "mp3\n"]) {
    it(`has the format ${JSON.stringify(format)}`, () => {
      assert.deepEqual(convert({ format }), { skipped: "unsupported_format" });
    });
  }

  it("has no start time", () => {
    assert.deepEqual(convert({ startedAt: null }), { skipped: "no_start_time" });
  });

  for (const number of ["9876500001", "+6591234567", "sip:a@phone.plivo.com", null]) {
    it(`has the number ${number} on either side`, () => {
      assert.deepEqual(convert({ from: number }), { skipped: "not_an_indian_number" });
      assert.deepEqual(convert({ from: `91${own}`, to: number }), { skipped: "not_an_indian_number" });
    });
  }

  it("has no own number", () => {
    assert.deepEqual(convert({ to: "919876500009" }), { skipped: "no_own_number" });
  });

  it("has two own numbers", () => {
    assert.deepEqual(convert({ from: `91${otherOwn}` }), { skipped: "only_own_numbers" });
  });
});

describe("an Indian number", () => {
  for (const value of ["919876500001", "+919876500001"]) {
    it(`is read from ${value}`, () => {
      assert.equal(toIndianNumber(value), "9876500001");
    });
  }

  for (const value of [
    "9876500001",
    "09876500001",
    "+6591234567",
    "659876500001",
    "91987650001",
    "9198765000012",
    "00919876500001",
    "91 98765 00001",
    "919876500001\n",
    "sip:a@phone.plivo.com",
    "sip:919876500001@phone.plivo.com",
    "",
    null,
  ]) {
    it(`isn't read from ${JSON.stringify(value)}`, () => {
      assert.equal(toIndianNumber(value), null);
    });
  }
});
