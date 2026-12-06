import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { encodeStateSync, parseWatchMessage } from "../shared/protocol.mjs";

// Vela transpiles its .js modules. Load the source as ESM on Node 18 as well.
const protocolSource = readFileSync(new URL("../watch-app/src/common/protocol.js", import.meta.url));
const { buildDecidePayload, buildSyncPayload, formatRelativeTime, kindLabel, riskLabel, safeParsePacket } =
  await import(`data:text/javascript;base64,${protocolSource.toString("base64")}`);

test("watch protocol formats relative times from millisecond timestamps", () => {
  const now = 1_800_000_000_000;
  for (const [elapsedMs, label] of [
    [-60_000, "刚刚"],
    [0, "刚刚"],
    [59_999, "刚刚"],
    [60_000, "1分钟前"],
    [2 * 60_000, "2分钟前"],
    [59 * 60_000, "59分钟前"],
    [60 * 60_000, "1小时前"],
    [1_439 * 60_000, "23小时前"],
    [1_440 * 60_000, "1天前"],
    [2_880 * 60_000, "2天前"],
  ]) {
    assert.equal(formatRelativeTime(now - elapsedMs, now), label);
  }
  for (const timestamp of [undefined, null, "", "1800000000000", 0, -1, NaN, Infinity]) {
    assert.equal(formatRelativeTime(timestamp, now), "", String(timestamp));
  }
});

test("watch protocol reads bridge packets, labels approvals and encodes decisions", () => {
  const timestamp = 1_800_000_000_000;
  const packet = safeParsePacket(encodeStateSync({
    connected: true,
    items: [{ requestId: "r1", threadId: "t1", requestKind: "command", createdAtMs: timestamp }],
  }));
  assert.equal(packet.op, "state");
  assert.equal(packet.items[0].ts, timestamp);
  assert.equal(safeParsePacket(packet), packet);
  assert.equal(safeParsePacket("{broken"), null);
  assert.equal(safeParsePacket(null), null);
  assert.equal(kindLabel(packet.items[0].k), "终端命令");
  assert.equal(kindLabel("unknown"), "审批请求");
  assert.equal(riskLabel(packet.items[0]), "常规操作");
  assert.equal(riskLabel({ risk: "medium" }), "变更操作");
  assert.equal(riskLabel({ risk: "high", riskNote: "集群变更" }), "高危: 集群变更");
  assert.equal(riskLabel({ blocked: true, riskNote: "集群变更" }), "锁定: 集群变更");
  assert.deepEqual(parseWatchMessage(buildSyncPayload()), { op: "sync" });
  for (const decision of ["accept", "acceptForSession", "decline"]) {
    assert.deepEqual(parseWatchMessage(buildDecidePayload(packet.items[0], decision)), {
      op: "decide", requestId: "r1", threadId: "t1", decision,
    });
  }
});

test("watch confirmation rejects a replaced or newly blocked request", () => {
  const pageSource = readFileSync(new URL("../watch-app/src/pages/index/index.ux", import.meta.url), "utf8");
  const [, pageDefinition] = pageSource.match(/export default (\{[\s\S]+\})\s*<\/script>/);
  const page = runInNewContext(`(${pageDefinition})`, { buildDecidePayload });
  const target = { id: "r1", tid: "t1", risk: "high" };
  const sent = [];
  const view = {
    ...page.private,
    ...page,
    currentItem: target,
    conn: { send: ({ data }) => sent.push(data) },
  };

  view.onTapAccept();
  assert.equal(view.confirmVisible, true);
  view.currentItem = { ...target, id: "r2" };
  view.confirmSubmit();
  assert.equal(view.confirmVisible, false);
  assert.equal(view.bannerText, "待批请求已变更，请重新核对");

  view.currentItem = target;
  view.onTapAcceptSession();
  view.currentItem = { ...target, blocked: true };
  view.confirmSubmit();
  assert.deepEqual(sent, []);

  view.currentItem = target;
  view.onTapAccept();
  view.currentItem = { ...target };
  view.confirmSubmit();
  assert.deepEqual(sent, [{ v: 1, op: "decide", id: "r1", tid: "t1", d: "accept" }]);
});

test("Vela interconnect sends object data for sync and accepts a phone state response", () => {
  const pageSource = readFileSync(new URL("../watch-app/src/pages/index/index.ux", import.meta.url), "utf8");
  const [, pageDefinition] = pageSource.match(/export default (\{[\s\S]+\})\s*<\/script>/);
  const conn = {
    getReadyState({ success }) {
      success({ status: 1 });
    },
    send({ data, success, fail }) {
      if (typeof data !== "object") {
        fail("invalid data", 202);
        return;
      }
      assert.deepEqual(data, { v: 1, op: "sync" });
      success();
      this.onmessage({ data: encodeStateSync({ connected: true, items: [] }) });
    },
  };
  const page = runInNewContext(`(${pageDefinition})`, {
    interconnect: { instance: () => conn },
    buildSyncPayload,
    safeParsePacket,
    setTimeout() {},
  });
  const view = { ...page.private, ...page };
  view.initInterconnect();
  assert.equal(view.connected, true);
  assert.equal(view.t3Online, true);
  assert.equal(view.syncing, false);
  assert.equal(view.bannerText, "");
});

test("Vela replies to string and object PINGs without changing approval state", () => {
  const pageSource = readFileSync(new URL("../watch-app/src/pages/index/index.ux", import.meta.url), "utf8");
  const [, pageDefinition] = pageSource.match(/export default (\{[\s\S]+\})\s*<\/script>/);
  const sent = [];
  const timers = new Map();
  let timerId = 0;
  let vibrations = 0;
  const now = 1_800_000_000_000;
  const conn = {
    getReadyState({ success }) { success({ status: 2 }); },
    send({ data }) { sent.push({ ...data }); },
  };
  const page = runInNewContext(`(${pageDefinition})`, {
    interconnect: { instance: () => conn },
    safeParsePacket,
    Date: { now: () => now },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  });
  const view = { ...page.private, ...page, vibrateShort() { vibrations++; } };
  view.initInterconnect();
  const state = { op: "state", ok: true, items: [{ id: "approval" }] };
  conn.onmessage({ data: state });
  conn.onmessage({ data: '{"t":"ping","n":1}' });
  conn.onmessage({ data: { t: "ping", n: 2 } });
  conn.onmessage({ data: { t: "ping", n: "invalid" } });

  assert.deepEqual(sent, [1, 2].map(n => ({ t: "pong", n, ts: now, app: "com.t3band.approver" })));
  assert.equal(view.probeText, "探针 PING #2");
  assert.equal(vibrations, 3);
  assert.equal(view.items, state.items);
  assert.equal(view.t3Online, true);
  assert.equal(timers.size, 1);
  timers.get(timerId)();
  assert.equal(view.probeText, "");
  conn.onmessage({ data: { op: "ack", id: "approval", ok: true } });
  assert.equal(view.items.length, 0);
});
