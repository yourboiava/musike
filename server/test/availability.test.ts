// The web app's check of whether a track in a list can play (web/src/lib/availability.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { availability, type AvailabilityState } from "../../web/src/lib/availability.js";

const state = (o: Partial<AvailabilityState> = {}): AvailabilityState => ({
  online: true,
  downloaded: () => false,
  missing: () => false,
  personal: new Set(),
  server: new Set(["srv:AAAAAAAAAAAAAAAA"]),
  ...o,
});

test("a file of your own plays only where it is", () => {
  assert.equal(availability("local:x", state({ personal: new Set(["local:x"]) })), "ok");
  assert.equal(availability("local:y", state()), "gone");
});

test("without a network only what's downloaded plays", () => {
  assert.equal(availability("BBBBBBBBBBB", state({ online: false })), "offline");
  assert.equal(availability("BBBBBBBBBBB", state({ online: false, downloaded: () => true })), "ok");
  assert.equal(availability("BBBBBBBBBBB", state({ online: false, missing: () => true })), "gone");
  assert.equal(availability("srv:AAAAAAAAAAAAAAAA", state({ online: false })), "offline");
});

test("a server without internet plays its own files and the tracks it saved, nothing else from YouTube", () => {
  const cut = { youtube: false, saved: new Set(["DDDDDDDDDDD"]) };
  assert.equal(availability("BBBBBBBBBBB", state(cut)), "offline");
  assert.equal(availability("BBBBBBBBBBB", state({ ...cut, missing: () => true })), "gone");
  assert.equal(availability("DDDDDDDDDDD", state({ ...cut, missing: () => true })), "ok");
  assert.equal(availability("BBBBBBBBBBB", state({ ...cut, downloaded: () => true })), "ok");
  assert.equal(availability("srv:AAAAAAAAAAAAAAAA", state(cut)), "ok");
});

test("a file gone from the server is gone; online, the rest streams", () => {
  assert.equal(availability("srv:AAAAAAAAAAAAAAAA", state()), "ok");
  assert.equal(availability("srv:CCCCCCCCCCCCCCCC", state()), "gone");
  assert.equal(availability("srv:CCCCCCCCCCCCCCCC", state({ server: null })), "ok");
  assert.equal(availability("BBBBBBBBBBB", state({ missing: () => true })), "ok");
});

test("a server out of reach: YouTube still plays from the device, the server's files don't", () => {
  const down = { serverUp: false, youtube: false };
  assert.equal(availability("BBBBBBBBBBB", state(down)), "ok");
  assert.equal(availability("srv:AAAAAAAAAAAAAAAA", state(down)), "offline");
  assert.equal(availability("srv:AAAAAAAAAAAAAAAA", state({ ...down, downloaded: () => true })), "ok");
  assert.equal(availability("BBBBBBBBBBB", state({ ...down, online: false })), "offline");
});
