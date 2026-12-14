import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ACK_STATUSES,
  DEFAULT_PAGE_SIZE,
  MAX_ID_BYTES,
  MAX_PAGE_SIZE,
  MAX_STATE_BYTES,
  PROTOCOL_VERSION,
  VALID_WATCH_DECISIONS,
  WATCH_APP_PACKAGE,
  buildAckPacket,
  buildStatePacket,
  compactApprovalItem,
  compactKey,
  computeItemRevision,
  fnv1a64Hex,
  parseWatchMessage,
  truncateTextInfo,
  utf8Length,
  watchActsFor,
} from "../shared/protocol.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/protocol-v2-vectors.json", import.meta.url), "utf8"),
);

test("protocol V2 constants are the shared contract", () => {
  assert.equal(PROTOCOL_VERSION, 2);
  assert.equal(WATCH_APP_PACKAGE, "com.t3band.approver");
  assert.equal(MAX_STATE_BYTES, 1500);
  assert.deepEqual(VALID_WATCH_DECISIONS, ["accept", "decline"]);
  assert.deepEqual(ACK_STATUSES, [
    "applied",
    "already_resolved",
    "expired",
    "rejected",
    "failed",
  ]);
  assert.ok(DEFAULT_PAGE_SIZE >= 1 && DEFAULT_PAGE_SIZE <= MAX_PAGE_SIZE);
});

test("FNV-1a 64-bit vectors", () => {
  for (const vector of vectors.fnv) {
    assert.equal(fnv1a64Hex(vector.input), vector.hex, JSON.stringify(vector.input));
  }
});

test("item revision vectors are stable and immutable", () => {
  for (const vector of vectors.revisions) {
    assert.equal(computeItemRevision(vector.item), vector.rev);
  }
  const base = vectors.revisions[0].item;
  assert.notEqual(
    computeItemRevision(base),
    computeItemRevision({ ...base, prompt: `${base.prompt} ` }),
  );
  assert.notEqual(
    computeItemRevision(base),
    computeItemRevision({ ...base, risk: "high" }),
  );
});

test("compactApprovalItem vectors", () => {
  for (const vector of vectors.compact) {
    assert.deepEqual(compactApprovalItem(vector.item), vector.expect, vector.name);
  }
});

test("long ids are mapped to a bounded deterministic key", () => {
  const longId = "request-" + "a".repeat(300);
  const key = compactKey(longId);
  assert.ok(utf8Length(key) <= MAX_ID_BYTES);
  assert.match(key, /^~[0-9a-f]{16}$/);
  assert.equal(compactKey(longId), key);
  assert.equal(compactKey("short"), "short");
});

test("state packet vectors preserve pagination and the 1500-byte budget", () => {
  for (const vector of vectors.state) {
    const packet = buildStatePacket(vector.args);
    assert.deepEqual(packet, vector.expect, vector.name);
    const budget = vector.args.maxBytes ?? MAX_STATE_BYTES;
    assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= budget, vector.name);
  }
});

test("an oversized single item becomes a visible placeholder, never an empty page", () => {
  const packet = buildStatePacket({
    online: true,
    items: [
      {
        id: "r1",
        tid: "t1",
        requestKind: "command",
        prompt: "x".repeat(10000),
        risk: "low",
        allowWatchApprove: true,
        ts: 1800000000000,
      },
    ],
    page: 1,
    pageSize: 3,
    maxBytes: 280,
  });
  assert.equal(packet.total, 1);
  assert.equal(packet.items.length, 1);
  assert.equal(packet.items[0].id, "r1");
  assert.equal(packet.items[0].trunc, true);
  assert.deepEqual(packet.items[0].acts, ["decline"]);
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= MAX_STATE_BYTES);
});

test("pagination clamps out-of-range pages and reports hasMore", () => {
  const items = Array.from({ length: 7 }, (_, index) => ({
    id: `r${index}`,
    tid: `t${index}`,
    requestKind: "command",
    prompt: `echo ${index}`,
    risk: "low",
    allowWatchApprove: true,
    ts: 1800000000000 + index,
  }));
  const first = buildStatePacket({ items, page: 1, pageSize: 3 });
  assert.equal(first.page, 1);
  assert.equal(first.total, 7);
  assert.equal(first.hasMore, true);
  assert.equal(first.items.length, 3);
  const last = buildStatePacket({ items, page: 99, pageSize: 3 });
  assert.equal(last.page, 3);
  assert.equal(last.hasMore, false);
  assert.equal(last.items.length, 1);
});

test("budget-driven shrink removes wrist approval from partially shown commands", () => {
  const items = Array.from({ length: 3 }, (_, index) => ({
    id: `r${index}`,
    tid: `t${index}`,
    requestKind: "command",
    prompt: "核".repeat(180),
    risk: "low",
    allowWatchApprove: true,
    ts: 1800000000000 + index,
  }));
  const packet = buildStatePacket({ items, page: 1, pageSize: 3 });
  assert.equal(packet.items.length, 3);
  for (const item of packet.items) {
    assert.equal(item.trunc, true);
    assert.deepEqual(item.acts, ["decline"]);
  }
});

test("ack packet vectors and strict status enum", () => {
  for (const vector of vectors.ack) {
    assert.deepEqual(buildAckPacket(vector.args), vector.expect, vector.name);
  }
  for (const status of ["ok", "success", "expired-ok", "", undefined]) {
    assert.throws(() => buildAckPacket({ status }), RangeError, String(status));
  }
});

test("parseWatchMessage vectors: strict version, decisions and message types", () => {
  for (const vector of vectors.parse) {
    assert.deepEqual(parseWatchMessage(vector.raw), vector.expect, vector.name);
  }
  assert.deepEqual(parseWatchMessage({ v: 2, t: "sync" }), { ok: true, type: "sync" });
  assert.deepEqual(parseWatchMessage({ v: 2, t: "page", page: 3 }), {
    ok: true,
    type: "page",
    page: 3,
  });
  assert.deepEqual(parseWatchMessage({ v: 2, t: "ping", n: 1 }), {
    ok: true,
    type: "ping",
    n: 1,
  });
});

test("forged session/always decisions and protocol downgrades are rejected", () => {
  for (const decision of ["acceptForSession", "acceptAlways", "ACCEPT", "allow", "approve"]) {
    const parsed = parseWatchMessage({
      v: 2,
      t: "decide",
      id: "r1",
      tid: "t1",
      rev: "0123456789abcdef",
      d: decision,
      opId: "op-1",
    });
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "invalid_decision");
  }
  for (const raw of [
    { v: 1, t: "sync" },
    { t: "sync" },
    { v: "2", t: "sync" },
    { v: 3, t: "sync" },
  ]) {
    assert.deepEqual(parseWatchMessage(raw), {
      ok: false,
      error: "unsupported_protocol_version",
    });
  }
});

test("truncateTextInfo vectors keep surrogate pairs intact", () => {
  for (const vector of vectors.truncation) {
    const info = truncateTextInfo(vector.input, vector.maxLen);
    assert.equal(info.text, vector.expectText, vector.name);
    assert.equal(info.truncated, vector.expectTruncated, vector.name);
    if (vector.validUtf16) {
      assert.ok(!/[\uD800-\uDBFF]$/.test(info.text), `${vector.name}: dangling high surrogate`);
    }
  }
  const emoji = "😀".repeat(200);
  const info = truncateTextInfo(emoji, 180);
  assert.equal(info.truncated, true);
  assert.ok(info.text.length <= 180);
  assert.ok(!/[\uD800-\uDBFF]$/.test(info.text));
});

test("watchActsFor never offers accept unless the request is allow-listed", () => {
  assert.deepEqual(watchActsFor({ allowWatchApprove: true }), ["accept", "decline"]);
  assert.deepEqual(watchActsFor({ allowWatchApprove: false }), ["decline"]);
  assert.deepEqual(watchActsFor({ allowWatchApprove: true, userOnly: true }), []);
  assert.deepEqual(watchActsFor({}), ["decline"]);
});

test("request kind is capped to 24 characters in the compact packet", () => {
  const longKind = "k".repeat(40);
  const compact = compactApprovalItem({
    id: "r1",
    tid: "t1",
    requestKind: longKind,
    prompt: "x",
    allowWatchApprove: true,
  });
  assert.equal(compact.k.length, 24);
  assert.equal(compact.k, "k".repeat(23) + "…");
  // The revision still keys off the full raw kind, not the truncated display.
  assert.notEqual(
    computeItemRevision({ id: "r1", tid: "t1", requestKind: longKind, prompt: "x" }),
    computeItemRevision({ id: "r1", tid: "t1", requestKind: `${longKind}z`, prompt: "x" }),
  );
});

test("budget collapse yields an empty-acts placeholder and still reports hasMore", () => {
  const items = Array.from({ length: 5 }, (_, index) => ({
    id: `r${index}`,
    tid: `t${index}`,
    requestKind: "command",
    prompt: "x".repeat(400),
    risk: "low",
    allowWatchApprove: true,
    ts: 1800000000000 + index,
  }));
  const packet = buildStatePacket({ items, page: 1, pageSize: 3, maxBytes: 300 });
  assert.equal(packet.items.length, 1);
  assert.deepEqual(packet.items[0].acts, []);
  assert.equal(packet.items[0].trunc, true);
  assert.equal(packet.hasMore, true);
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= 300);
});