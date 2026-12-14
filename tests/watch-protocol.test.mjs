import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const protocolSource = readFileSync(
  new URL("../watch-app/src/common/protocol.js", import.meta.url),
);
const watchProtocol = await import(
  `data:text/javascript;base64,${protocolSource.toString("base64")}`
);
const {
  PROTOCOL_VERSION,
  WATCH_APP_PACKAGE,
  buildDecidePayload,
  buildPagePayload,
  buildPongPayload,
  buildSyncPayload,
  createOpId,
  formatRelativeTime,
  formatSyncText,
  itemMatchesSnapshot,
  kindLabel,
  riskLabel,
  safeParsePacket,
} = watchProtocol;

const pageSource = readFileSync(
  new URL("../watch-app/src/pages/index/index.ux", import.meta.url),
  "utf8",
);
const [, pageDefinition] = pageSource.match(/export default (\{[\s\S]+\})\s*<\/script>/);
const pageFactory = runInNewContext(`(${pageDefinition})`, {});

function createHarness({ now = 1_800_000_000_000, readyStatus = 1 } = {}) {
  const sent = [];
  const timeouts = new Map();
  const delays = new Map();
  const intervals = new Map();
  let timerId = 0;
  const conn = {
    getReadyState({ success }) {
      success({ status: readyStatus });
    },
    send(message) {
      sent.push(message.data);
      message.success?.();
    },
  };
  const sandbox = {
    PROTOCOL_VERSION,
    WATCH_APP_PACKAGE,
    kindLabel,
    riskLabel,
    formatRelativeTime,
    formatSyncText,
    isStateStale: watchProtocol.isStateStale,
    buildSyncPayload,
    buildPagePayload,
    buildDecidePayload,
    buildPongPayload,
    createOpId,
    safeParsePacket,
    itemMatchesSnapshot,
    interconnect: { instance: () => conn },
    vibrator: { vibrate() {} },
    Date: { now: () => now },
    setTimeout(callback, delay) {
      const id = ++timerId;
      timeouts.set(id, callback);
      delays.set(id, delay);
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
      delays.delete(id);
    },
    setInterval(callback) {
      const id = ++timerId;
      intervals.set(id, callback);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };
  const page = runInNewContext(`(${pageDefinition})`, sandbox);
  const view = Object.assign({}, page.private, page);
  for (const [name, compute] of Object.entries(page.computed)) {
    Object.defineProperty(view, name, {
      configurable: true,
      get() {
        return compute.call(this);
      },
    });
  }
  return { view, conn, sent, timeouts, delays, intervals, now };
}

function makeItem(overrides = {}) {
  return {
    id: "r1",
    tid: "t1",
    rev: "0123456789abcdef",
    k: "command",
    title: "Unit Tests",
    p: "npm test",
    trunc: false,
    r: "",
    risk: "low",
    riskNote: "",
    acts: ["accept", "decline"],
    ts: 1_800_000_000_000,
    ...overrides,
  };
}

function statePacket(items, overrides = {}) {
  return {
    v: 2,
    t: "state",
    online: true,
    syncedAt: 1_800_000_000_000,
    seq: 1,
    page: 1,
    pageSize: 3,
    total: items.length,
    hasMore: false,
    items,
    ...overrides,
  };
}

test("generated watch protocol helpers format time, labels and payloads", () => {
  const now = 1_800_000_000_000;
  assert.equal(formatRelativeTime(now - 30_000, now), "刚刚");
  assert.equal(formatRelativeTime(now - 60_000, now), "1分钟前");
  assert.equal(formatRelativeTime(now - 3_600_000, now), "1小时前");
  assert.equal(formatRelativeTime(now - 86_400_000, now), "1天前");
  assert.equal(formatRelativeTime(0, now), "");
  assert.equal(formatSyncText(0, now), "尚未同步");
  assert.match(formatSyncText(now, now), /刚刚|:/);
  assert.equal(kindLabel("command"), "终端命令");
  assert.equal(kindLabel("unknown"), "审批请求");
  assert.equal(riskLabel(makeItem()), "常规操作");
  assert.equal(riskLabel(makeItem({ risk: "medium" })), "变更操作");
  assert.equal(riskLabel(makeItem({ risk: "high", riskNote: "高危" })), "高危: 高危");
  assert.equal(riskLabel(makeItem({ acts: ["decline"] })), "仅手机批准");
  assert.equal(riskLabel(makeItem({ acts: [] })), "仅手机处理");

  assert.deepEqual(buildSyncPayload(), { v: 2, t: "sync" });
  assert.deepEqual(buildPagePayload(2), { v: 2, t: "page", page: 2 });
  const item = makeItem();
  assert.deepEqual(buildDecidePayload(item, "accept", "op-1"), {
    v: 2,
    t: "decide",
    id: "r1",
    tid: "t1",
    rev: "0123456789abcdef",
    d: "accept",
    opId: "op-1",
  });
  assert.equal(buildDecidePayload(item, "acceptAlways", "op-1"), null);
  assert.deepEqual(buildPongPayload(7, now), {
    v: 2,
    t: "pong",
    n: 7,
    ts: now,
    app: "com.t3band.approver",
  });
  assert.match(createOpId(now, 0.5), /^op-/);
  assert.equal(itemMatchesSnapshot(item, { id: "r1", tid: "t1", rev: item.rev }), true);
  assert.equal(
    itemMatchesSnapshot(item, { id: "r1", tid: "t1", rev: "ffffffffffffffff" }),
    false,
  );
  assert.equal(safeParsePacket('{"v":2,"t":"state"}').t, "state");
  assert.equal(safeParsePacket("{broken"), null);
});

test("page init sends Protocol V2 sync and does not leak timers across onShow", () => {
  const { view, sent, intervals } = createHarness();
  view.onInit();
  view.onShow();
  view.onShow();
  assert.deepEqual(sent[0], { v: 2, t: "sync" });
  assert.equal(intervals.size, 1);
  assert.equal(view.connected, true);
  assert.equal(view.syncing, true);
  view.onDestroy();
  assert.equal(intervals.size, 0);
  assert.equal(view.ageTimer, null);
  assert.equal(view.syncTimer, null);
});

test("page renders acts dynamically and deletes session approval", () => {
  const { view } = createHarness();
  view.t3Online = true;
  view.syncedAt = view.nowMs = 1_800_000_000_000;

  view.items = [makeItem()];
  view.currentIndex = 0;
  assert.equal(view.hasAccept, true);
  assert.equal(view.declineOnly, false);
  assert.equal(view.actsEmpty, false);
  assert.equal(view.acceptDisabled, false);

  view.items = [makeItem({ acts: ["decline"] })];
  assert.equal(view.hasAccept, false);
  assert.equal(view.declineOnly, true);
  assert.equal(view.actsEmpty, false);

  view.items = [makeItem({ acts: [] })];
  assert.equal(view.hasAccept, false);
  assert.equal(view.declineOnly, false);
  assert.equal(view.actsEmpty, true);

  assert.equal(pageSource.includes("本次会话"), false);
  assert.equal(pageSource.includes("acceptForSession"), false);
  assert.equal(pageSource.includes("acceptAlways"), false);
});

test("TOCTOU: a changed or removed item cancels an open confirmation", () => {
  const { view, sent } = createHarness();
  const item = makeItem();
  view.items = [item];
  view.currentIndex = 0;
  view.t3Online = true;
  view.syncedAt = view.nowMs = 1_800_000_000_000;
  view.conn = { send: (message) => sent.push(message.data) };

  view.onTapAccept();
  assert.equal(view.confirmVisible, true);
  assert.equal(view.confirmSnapshot.rev, item.rev);
  view.handleState(statePacket([{ ...item, rev: "ffffffffffffffff" }]));
  assert.equal(view.confirmVisible, false);
  assert.equal(view.bannerText, "请求已变更，已取消确认");

  view.onTapAccept();
  assert.equal(view.confirmVisible, true);
  view.handleState(statePacket([]));
  assert.equal(view.confirmVisible, false);
  assert.equal(view.bannerText, "请求已变更，已取消确认");

  view.confirmSnapshot = { id: item.id, tid: item.tid, rev: item.rev, p: item.p, risk: item.risk };
  view.items = [{ ...item, rev: "ffffffffffffffff" }];
  view.confirmSubmit();
  assert.equal(sent.length, 0);
  assert.equal(view.bannerText, "请求已变更，已取消确认");
});

test("confirmation submits rev and opId and only the matching ack unlocks", () => {
  const { view, sent, timeouts } = createHarness();
  const item = makeItem();
  view.items = [item];
  view.currentIndex = 0;
  view.t3Online = true;
  view.syncedAt = view.nowMs = 1_800_000_000_000;
  view.totalCount = 5;
  view.conn = { send: (message) => sent.push(message.data) };

  view.onTapAccept();
  view.confirmSubmit();
  assert.equal(sent.length, 1);
  const decide = sent[0];
  assert.equal(decide.v, 2);
  assert.equal(decide.t, "decide");
  assert.equal(decide.id, "r1");
  assert.equal(decide.tid, "t1");
  assert.equal(decide.rev, item.rev);
  assert.equal(decide.d, "accept");
  assert.match(decide.opId, /^op-/);
  assert.equal(view.submitting, true);
  assert.equal(view.pendingOpId.opId, decide.opId);
  assert.equal(timeouts.size, 1);

  view.handleAck({ v: 2, t: "ack", id: "r1", opId: "wrong", status: "applied" });
  assert.equal(view.submitting, true);
  assert.equal(timeouts.size, 1);
  view.handleAck({ v: 2, t: "ack", id: "other", opId: decide.opId, status: "applied" });
  assert.equal(view.submitting, true);
  assert.equal(timeouts.size, 1);

  view.handleAck({ v: 2, t: "ack", id: "r1", opId: decide.opId, status: "applied" });
  assert.equal(view.submitting, false);
  assert.equal(view.pendingOpId, null);
  assert.equal(timeouts.size, 0);
  assert.equal(view.totalCount, 5, "ack must not decrement the phone-owned total");
  assert.equal(view.bannerText, "");

  view.items = [item];
  view.submitting = false;
  view.pendingOpId = { id: "r1", tid: "t1", rev: item.rev, opId: "op-expired" };
  view.handleAck({ v: 2, t: "ack", id: "r1", opId: "op-expired", status: "expired" });
  assert.equal(view.bannerText, "请求已过期，请刷新");

  view.submitting = true;
  view.pendingOpId = { id: "r1", tid: "t1", rev: item.rev, opId: "op-timeout" };
  view.submitTimer = 99;
  timeouts.set(99, () => {});
  view.handleAck({ v: 2, t: "ack", id: "r1", opId: "op-timeout", status: "rejected", msg: "仅手机" });
  assert.equal(view.bannerText, "仅手机");
});

test("out-of-order state packets are dropped by seq", () => {
  const { view } = createHarness();
  view.handleState(statePacket([makeItem()], { seq: 5 }));
  assert.equal(view.seq, 5);
  assert.equal(view.items.length, 1);

  // A delayed, older packet must not roll the UI back.
  view.handleState(statePacket([], { seq: 4 }));
  assert.equal(view.seq, 5);
  assert.equal(view.items.length, 1);

  view.handleState(statePacket([], { seq: 6 }));
  assert.equal(view.seq, 6);
  assert.equal(view.items.length, 0);
});

test("acks with a stale revision are ignored", () => {
  const { view, sent } = createHarness();
  const item = makeItem();
  view.items = [item];
  view.currentIndex = 0;
  view.t3Online = true;
  view.syncedAt = view.nowMs = 1_800_000_000_000;
  view.conn = { send: (message) => sent.push(message.data) };

  view.onTapAccept();
  view.confirmSubmit();
  const pending = view.pendingOpId;
  assert.equal(view.submitting, true);

  view.handleAck({
    v: 2, t: "ack", id: "r1", rev: "ffffffffffffffff", opId: pending.opId, status: "applied",
  });
  assert.equal(view.submitting, true, "ack for another revision must not unlock");

  view.handleAck({ v: 2, t: "ack", id: "r1", rev: item.rev, opId: pending.opId, status: "applied" });
  assert.equal(view.submitting, false);
});

test("submit timeout clears the lock and reports it", () => {
  const { view, timeouts, delays } = createHarness();
  const item = makeItem({ acts: ["decline"] });
  view.items = [item];
  view.currentIndex = 0;
  view.conn = { send() {} };
  view.submitDecision("decline");
  assert.equal(view.submitting, true);
  const [timerId] = [...timeouts.keys()];
  // 18s covers the Android 15s RPC TTL plus ~3s of BLE transfer slack.
  assert.equal(delays.get(timerId), 18000);
  const callback = timeouts.get(timerId);
  callback();
  assert.equal(view.submitting, false);
  assert.equal(view.pendingOpId, null);
  assert.equal(view.bannerText, "等待手机响应超时，请刷新");
});

test("pagination requests the next page and reports the real position", () => {
  const { view, sent } = createHarness();
  view.items = [makeItem({ id: "r3" }), makeItem({ id: "r4" }), makeItem({ id: "r5" })];
  view.page = 1;
  view.pageSize = 3;
  view.totalCount = 10;
  view.hasMore = true;
  view.currentIndex = 2;
  view.conn = { send: (message) => sent.push(message.data) };

  assert.equal(view.currentPosition, 3);
  view.nextItem();
  assert.deepEqual(sent.at(-1), { v: 2, t: "page", page: 2 });

  view.page = 2;
  view.currentIndex = 1;
  assert.equal(view.currentPosition, 5);
  view.currentIndex = 0;
  view.prevItem();
  assert.deepEqual(sent.at(-1), { v: 2, t: "page", page: 1 });

  view.confirmVisible = true;
  const count = sent.length;
  view.nextItem();
  assert.equal(sent.length, count);
});

test("ping/pong uses Protocol V2 and never disturbs the confirmation", () => {
  const { view, sent } = createHarness();
  view.conn = { send: (message) => sent.push(message.data) };
  view.items = [makeItem()];
  view.currentIndex = 0;
  view.confirmVisible = true;
  view.confirmSnapshot = { id: "r1", tid: "t1", rev: "0123456789abcdef", p: "npm test", risk: "low" };

  view.handleIncoming({ v: 2, t: "ping", n: 7 });
  assert.deepEqual(sent.at(-1), {
    v: 2,
    t: "pong",
    n: 7,
    ts: 1_800_000_000_000,
    app: "com.t3band.approver",
  });
  assert.equal(view.probeText, "探针 PING #7");
  assert.equal(view.confirmVisible, true);
  assert.equal(view.confirmSnapshot.rev, "0123456789abcdef");

  const count = sent.length;
  view.handleIncoming({ v: 2, t: "ping", n: "nope" });
  view.handleIncoming({ v: 1, t: "ping", n: 9 });
  view.handleIncoming({ v: 2, t: "state" });
  assert.equal(sent.length, count);
});

test("state messages drive the honest status bar and stale approval lock", () => {
  const { view } = createHarness();
  view.conn = { send() {} };
  view.handleState(statePacket([makeItem()], { online: false, syncedAt: 0 }));
  assert.equal(view.connected, true);
  assert.equal(view.t3Online, false);
  assert.equal(view.statusText, "手机离线");
  assert.equal(view.acceptDisabled, true);
  assert.equal(view.staleHint, "手机离线，暂不能批准");

  view.handleState(statePacket([makeItem()], { online: true, syncedAt: view.nowMs - 120_000 }));
  assert.equal(view.t3Online, true);
  assert.equal(view.acceptDisabled, true);
  assert.equal(view.staleHint, "状态已过期，请刷新后重试");

  view.handleState(statePacket([makeItem()], { online: true, syncedAt: view.nowMs - 1_000 }));
  assert.equal(view.acceptDisabled, false);
  assert.match(view.statusText, /^已连接 · /);
  assert.equal(view.emptyTitle, "暂无待批阅");
});
