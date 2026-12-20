import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomReadState } from "../src/agent-talk-rooms.js";

const key = "kdock_talk_seen_v1";
const room = (roomId, last) => ({ roomId, last, topic: "private", invite: "do-not-store", draft: "private" });
function mock(initial) {
  const db = {
    writes: 0, value: initial,
    getItem(id) { assert.equal(id, key); return db.value; },
    setItem(id, value) { assert.equal(id, key); db.value = value; db.writes++; },
    removeItem(id) { assert.equal(id, key); db.value = null; db.writes++; },
  };
  db.open = () => createRoomReadState(() => db);
  return db;
}

test("the initial list sets a baseline, later polls and restarts preserve unread rooms", () => {
  const db = mock();
  const a = "abcdef0123456789abcdef01";
  const reads = db.open();
  reads.baseline([room(a, 0), room("room-2", 104)]);
  assert.deepEqual(JSON.parse(db.value), { [a]: 0, "room-2": 104 });
  assert.equal(reads.unread(room(a, 0)), false);
  const later = [room(a, 7), room("room-2", 110)];
  reads.baseline(later);
  assert.ok(reads.unread(later[0]));
  assert.ok(reads.advance(a, 7));
  assert.equal(reads.advance(a, 7), false);
  assert.equal(reads.advance(a, 3), false);
  assert.equal(db.writes, 2);
  const reopened = db.open();
  reopened.baseline(later);
  assert.equal(reopened.unread(later[0]), false);
  assert.ok(reopened.unread(later[1]));
  assert.equal(reopened.unread({ ...later[1], archived: true }), false);
  assert.equal(reopened.unread(later[1]), true);
  reopened.forget(a);
  assert.deepEqual(JSON.parse(db.value), { "room-2": 104 });
  reopened.forget("room-2");
  assert.equal(db.value, null);
});

test("corrupt indices, unexpected values and invitation-like keys never become read records", () => {
  const db = mock('{"ok":4,"bad":-1,"extra":{"invite":"do-not-store"},"other":"2"}');
  const reads = db.open();
  reads.baseline([room("room", 19), room("bad", 5)]);
  for (const bad of ["", "http://example.invalid/join/fake", "f".repeat(48)]) {
    assert.equal(reads.advance(bad, 101), false);
  }
  for (const seq of [-1, 0.5, "20", Number.MAX_SAFE_INTEGER + 1, {}, null]) {
    assert.equal(reads.advance("room", seq), false);
  }
  assert.deepEqual(JSON.parse(db.value), { ok: 4, room: 19, bad: 5 });
  const malformed = mock("{");
  malformed.open().baseline([room("first", 1)]);
  assert.deepEqual(JSON.parse(malformed.value), { first: 1 });
});

test("blocked storage and full storage still track this window", () => {
  const disabled = () => { throw new Error("Unavailable"); };
  for (const storage of [disabled, () => ({ getItem: () => null, setItem: disabled, removeItem: disabled })]) {
    const reads = createRoomReadState(storage);
    reads.baseline([room("a", 49)]);
    assert.ok(reads.unread(room("a", 50)));
    assert.ok(reads.advance("a", 50));
    assert.equal(reads.unread(room("a", 50)), false);
    reads.forget("a");
  }
});
