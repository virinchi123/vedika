import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideBinding } from "../src/stored-file/voice-note-binding.js";

const gcsPath = "walk-ins/event-1/note-1.m4a";
const uploaded = { eventBookingId: "event-1", documentKind: "voice-note", operationId: "note-1" };
const request = {
  eventBookingId: "event-1",
  operationId: "note-1",
  interactionId: "interaction-1",
  voiceNoteId: "voice-note-1",
};
const bound = { ...uploaded, interactionId: "interaction-1", voiceNoteId: "voice-note-1" };

describe("binding a voice note", () => {
  for (const path of [gcsPath, "documents/event-1/voice-notes/note-1.m4a", "walk-ins/event-1/note-1.M4A"]) {
    it(`binds ${path}`, () => {
      assert.equal(decideBinding(uploaded, path, request), "bind");
    });
  }

  it("ignores spaces around labels and capitals in the kind", () => {
    const labels = {
      eventBookingId: " event-1 ",
      documentKind: " Voice-Note ",
      operationId: "note-1 ",
      interactionId: " ",
      voiceNoteId: "",
    };

    assert.equal(decideBinding(labels, gcsPath, request), "bind");
    assert.equal(
      decideBinding({ ...labels, interactionId: " interaction-1", voiceNoteId: "voice-note-1 " }, gcsPath, request),
      "already bound",
    );
  });

  it("recognises the same binding", () => {
    assert.equal(decideBinding(bound, gcsPath, request), "already bound");
  });

  for (const [description, labels] of [
    ["another interaction", { ...bound, interactionId: "interaction-2" }],
    ["another voice note", { ...bound, voiceNoteId: "voice-note-2" }],
    ["only this interaction", { ...uploaded, interactionId: "interaction-1" }],
    ["only this voice note", { ...uploaded, voiceNoteId: "voice-note-1" }],
  ] as const) {
    it(`refuses a file that is bound to ${description}`, () => {
      assert.equal(decideBinding(labels, gcsPath, request), "refuse");
    });
  }

  for (const [description, labels] of [
    ["no labels", {}],
    ["the label of another event", { ...uploaded, eventBookingId: "event-2" }],
    ["the label of another kind", { ...uploaded, documentKind: "document" }],
    ["the label of another operation", { ...uploaded, operationId: "note-2" }],
    ["the binding, but another event", { ...bound, eventBookingId: "event-2" }],
  ] as const) {
    it(`refuses a file with ${description}`, () => {
      assert.equal(decideBinding(labels, gcsPath, request), "refuse");
    });
  }

  it("refuses a request for another event or operation", () => {
    assert.equal(decideBinding(uploaded, gcsPath, { ...request, eventBookingId: "event-2" }), "refuse");
    assert.equal(decideBinding(uploaded, gcsPath, { ...request, operationId: "note-2" }), "refuse");
  });

  for (const path of [
    "walk-ins/event-2/note-1.m4a",
    "walk-ins/event-1/note-2.m4a",
    "walk-ins/event-1/note-1",
    "walk-ins/event-1/note-1.",
    "walk-ins/event-1/note-1.old.m4a",
    "walk-ins/event-1/voice-notes/note-1.m4a",
    "documents/event-1/note-1.m4a",
    "documents/event-1/files/note-1.m4a",
    "call-recordings/incoming/note-1.m4a",
  ]) {
    it(`refuses ${path}`, () => {
      assert.equal(decideBinding(uploaded, path, request), "refuse");
    });
  }

  it("refuses an event or operation that can't be part of a path", () => {
    const labels = { ...uploaded, eventBookingId: "event 1", operationId: "note 1" };

    assert.equal(
      decideBinding(labels, "walk-ins/event 1/note 1.m4a", {
        ...request,
        eventBookingId: "event 1",
        operationId: "note 1",
      }),
      "refuse",
    );
  });
});
