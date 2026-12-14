import assert from "node:assert/strict";
import test from "node:test";

import { computeItemRevision, WATCH_APP_PACKAGE } from "../shared/protocol.mjs";
import { T3BandBridge } from "../astrobox-plugin/src/bridge.js";

const WS_ID = 42;

function createBridge() {
  const frames = [];
  const watchPackets = [];
  const notifications = [];
  const removedNotifications = [];
  const registered = [];
  const bridge = new T3BandBridge({
    wsConnect(options) {
      assert.equal(options.url, "wss://demo.connect.t3.codes/ws?orchestrationProtocol=2");
      assert.equal(options.headers[0].value, "Bearer tok_demo");
      return { id: WS_ID };
    },
    wsSendText(_id, text) {
      frames.push(JSON.parse(text));
    },
    wsClose() {},
    sendToWatch(addr, pkg, data) {
      watchPackets.push({ addr, pkg, data: JSON.parse(data) });
    },
    registerWatchRecv(addr, pkg) {
      registered.push({ addr, pkg });
    },
    sendNotification(addr, message) {
      notifications.push({ addr, message });
    },
    removeNotification(addr, id) {
      removedNotifications.push({ addr, id });
    },
    setTimeout() {
      return 1;
    },
    clearTimer() {},
  });
  bridge.updateConfig({
    serverUrl: "https://demo.connect.t3.codes",
    accessToken: "tok_demo",
    deviceAddr: "AA:BB:CC:DD:EE:FF",
    envLabel: "Home PC",
  });
  return { bridge, frames, watchPackets, notifications, removedNotifications, registered };
}

function sendFrame(bridge, frame) {
  bridge.handleWsPluginEvent(JSON.stringify({ id: WS_ID, type: "text", data: JSON.stringify(frame) }));
}

function snapshotFrame(shellSubId, threads) {
  return {
    _tag: "Chunk",
    requestId: shellSubId,
    values: [{ kind: "snapshot", snapshot: { threads } }],
  };
}

function projectionFrame(requestId, requestIdValue, prompt, requestKind = "command", reason = "") {
  return {
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Success",
      value: {
        runtimeRequests: [],
        visibleTurnItems: [
          { type: "approval_request", requestId: requestIdValue, requestKind, prompt, reason },
        ],
        turnItems: [],
      },
    },
  };
}

function lastPacket(packets, type) {
  return packets.filter((packet) => packet.data.t === type).at(-1)?.data;
}

function lastState(packets) {
  return lastPacket(packets, "state");
}

function lastAck(packets) {
  return lastPacket(packets, "ack");
}

test("bridge starts closed, goes online only after the first T3 snapshot", () => {
  const { bridge, frames, watchPackets, registered } = createBridge();
  assert.equal(bridge.connect(), true);
  assert.deepEqual(registered, [{ addr: "AA:BB:CC:DD:EE:FF", pkg: WATCH_APP_PACKAGE }]);
  assert.equal(frames[0].tag, "orchestration.subscribeShell");

  const initialState = lastState(watchPackets);
  assert.equal(initialState.v, 2);
  assert.equal(initialState.t, "state");
  assert.equal(initialState.online, false);
  assert.equal(initialState.total, 0);

  const shellSubId = frames[0].id;
  sendFrame(bridge, snapshotFrame(shellSubId, [
    { id: "thr_safe", title: "Unit Tests", pendingRuntimeRequest: { id: "req_safe", kind: "command", createdAt: "2026-12-06T00:00:01Z" } },
  ]));
  assert.equal(bridge.firstSnapshotSeen, true);
  assert.equal(lastState(watchPackets).online, true);
});

test("bridge enriches details, enforces acts, and dispatches only explicit decisions", () => {
  const { bridge, frames, watchPackets, notifications, removedNotifications } = createBridge();
  assert.equal(bridge.connect(), true);
  const shellSubId = frames[0].id;

  sendFrame(bridge, snapshotFrame(shellSubId, [
    {
      id: "thr_safe",
      title: "Unit Tests",
      pendingRuntimeRequest: { id: "req_safe", kind: "command", createdAt: "2026-12-06T00:00:01Z" },
    },
    {
      id: "thr_danger",
      title: "Cleanup Script",
      pendingRuntimeRequest: { id: "req_danger", kind: "command", createdAt: "2026-12-06T00:00:02Z" },
    },
  ]));

  assert.equal(lastState(watchPackets).total, 2);
  assert.deepEqual(lastState(watchPackets).items.map((item) => item.acts), [["decline"], ["decline"]]);
  assert.ok(notifications.length >= 1);
  bridge.updateConfig({ enableFocusNotification: false });
  assert.equal(removedNotifications.length, 1);
  const before = notifications.length;
  bridge.updateConfig({ enableFocusNotification: true });
  assert.equal(notifications.length, before + 1);

  const projections = frames.filter((frame) => frame.tag === "orchestration.getThreadProjection");
  assert.equal(projections.length, 2);
  for (const request of projections) {
    const danger = request.payload.threadId === "thr_danger";
    sendFrame(bridge, projectionFrame(
      request.id,
      danger ? "req_danger" : "req_safe",
      danger ? "rm -rf ./production-db" : "git status --short",
      "command",
      danger ? "Clean directory" : "Verify test suite",
    ));
  }

  const state = lastState(watchPackets);
  assert.equal(state.total, 2);
  assert.equal(state.items[0].p, "git status --short");
  assert.equal(state.items[0].risk, "low");
  assert.deepEqual(state.items[0].acts, ["accept", "decline"]);
  assert.equal(state.items[1].p, "rm -rf ./production-db");
  assert.equal(state.items[1].risk, "high");
  assert.deepEqual(state.items[1].acts, ["decline"]);

  const safe = bridge.getEnrichedApprovals().find((item) => item.requestId === "req_safe");
  const safeRev = computeItemRevision(safe);
  const beforeDispatch = frames.length;
  bridge.handleWatchMessage({
    v: 2,
    t: "decide",
    id: "req_safe",
    tid: "thr_safe",
    rev: safeRev,
    d: "accept",
    opId: "op-1",
  });
  const dispatch = frames.slice(beforeDispatch).find((frame) => frame.tag === "orchestration.dispatchCommand");
  assert.ok(dispatch);
  assert.equal(dispatch.payload.type, "runtime-request.respond");
  assert.equal(dispatch.payload.decision, "accept");
  assert.equal("acceptForSession" in dispatch.payload, false);
  assert.equal("acceptAlways" in dispatch.payload, false);

  sendFrame(bridge, { _tag: "Exit", requestId: dispatch.id, exit: { _tag: "Success", value: null } });
  const ack = lastAck(watchPackets);
  assert.equal(ack.v, 2);
  assert.equal(ack.t, "ack");
  assert.equal(ack.id, "req_safe");
  assert.equal(ack.rev, safeRev);
  assert.equal(ack.opId, "op-1");
  assert.equal(ack.status, "applied");
  assert.equal(lastState(watchPackets).total, 1);
});

test("bridge rejects forged session approvals, stale revisions and expired ids", () => {
  const { bridge, frames, watchPackets } = createBridge();
  assert.equal(bridge.connect(), true);
  const shellSubId = frames[0].id;
  sendFrame(bridge, snapshotFrame(shellSubId, [
    { id: "thr_danger", title: "Cleanup", pendingRuntimeRequest: { id: "req_danger", kind: "command", createdAt: "2026-12-06T00:00:02Z" } },
  ]));
  const projection = frames.find((frame) => frame.tag === "orchestration.getThreadProjection");
  sendFrame(bridge, projectionFrame(projection.id, "req_danger", "rm -rf ./production-db"));

  const danger = bridge.getEnrichedApprovals()[0];
  const rev = computeItemRevision(danger);
  const dispatchCount = () => frames.filter((frame) => frame.tag === "orchestration.dispatchCommand").length;
  const before = dispatchCount();

  for (const decision of ["acceptAlways", "acceptForSession"]) {
    bridge.handleWatchMessage({ v: 2, t: "decide", id: "req_danger", tid: "thr_danger", rev, d: decision, opId: `op-${decision}` });
    assert.equal(dispatchCount(), before);
    assert.equal(lastState(watchPackets).t, "state");
  }

  bridge.handleWatchMessage({ v: 2, t: "decide", id: "req_danger", tid: "thr_danger", rev: "ffffffffffffffff", d: "accept", opId: "op-stale" });
  assert.equal(dispatchCount(), before);
  assert.equal(lastAck(watchPackets).status, "expired");
  assert.equal(lastAck(watchPackets).rev, rev);

  bridge.handleWatchMessage({ v: 2, t: "decide", id: "req_danger", tid: "thr_danger", rev, d: "accept", opId: "op-danger" });
  assert.equal(dispatchCount(), before);
  assert.equal(lastAck(watchPackets).status, "rejected");

  bridge.handleWatchMessage({ v: 2, t: "decide", id: "req_missing", tid: "thr_missing", rev: "0123456789abcdef", d: "accept", opId: "op-missing" });
  assert.equal(dispatchCount(), before);
  assert.equal(lastAck(watchPackets).status, "expired");
});

test("userOnly requests offer no actions and cannot be decided on the band", () => {
  const { bridge, frames, watchPackets } = createBridge();
  assert.equal(bridge.connect(), true);
  const shellSubId = frames[0].id;
  sendFrame(bridge, snapshotFrame(shellSubId, [
    { id: "thr_input", title: "Input", pendingRuntimeRequest: { id: "req_input", kind: "user_input", createdAt: "2026-12-06T00:00:03Z" } },
  ]));
  const item = bridge.getEnrichedApprovals()[0];
  assert.equal(item.userOnly, true);
  assert.deepEqual(lastState(watchPackets).items[0].acts, []);
  const rev = computeItemRevision(item);
  const before = frames.filter((frame) => frame.tag === "orchestration.dispatchCommand").length;
  bridge.handleWatchMessage({ v: 2, t: "decide", id: "req_input", tid: "thr_input", rev, d: "accept", opId: "op-input" });
  assert.equal(frames.filter((frame) => frame.tag === "orchestration.dispatchCommand").length, before);
  assert.equal(lastAck(watchPackets).status, "rejected");
  assert.match(lastAck(watchPackets).msg, /手机/);
});

test("bridge rejects decisions before the first snapshot and honours ping/page/sync", () => {
  const { bridge, frames, watchPackets } = createBridge();
  assert.equal(bridge.connect(), true);
  const shellSubId = frames[0].id;
  bridge.handleWatchMessage({ v: 2, t: "decide", id: "req", tid: "thr", rev: "0123456789abcdef", d: "accept", opId: "op-early" });
  assert.equal(lastAck(watchPackets).status, "failed");

  sendFrame(bridge, snapshotFrame(shellSubId, []));
  const before = watchPackets.length;
  bridge.handleWatchMessage({ v: 2, t: "ping", n: 5 });
  assert.equal(watchPackets.length, before + 1);
  assert.equal(lastState(watchPackets).t, "state");

  bridge.handleWatchMessage({ v: 2, t: "sync" });
  assert.equal(lastState(watchPackets).page, 1);
  bridge.handleWatchMessage({ v: 2, t: "page", page: 2 });
  assert.equal(lastState(watchPackets).page, 1, "empty queue clamps to page 1");
  bridge.handleWatchMessage({ v: 2, t: "page", page: 1 });
  assert.equal(lastState(watchPackets).page, 1);

  const payloadText = JSON.stringify({ v: 2, t: "sync" });
  bridge.handleWatchMessage(JSON.stringify({ addr: "AA:BB:CC:DD:EE:FF", pkgName: WATCH_APP_PACKAGE, payloadText }));
  assert.equal(lastState(watchPackets).t, "state");
  const count = watchPackets.length;
  bridge.handleWatchMessage(JSON.stringify({ addr: "other", pkgName: WATCH_APP_PACKAGE, payloadText }));
  assert.equal(watchPackets.length, count);
});

test("bridge paginates the watch state and keeps the total phone-owned", () => {
  const { bridge, frames, watchPackets } = createBridge();
  assert.equal(bridge.connect(), true);
  const shellSubId = frames[0].id;
  const threads = Array.from({ length: 7 }, (_, index) => ({
    id: `thr_${index}`,
    title: `Thread ${index}`,
    pendingRuntimeRequest: { id: `req_${index}`, kind: "command", createdAt: `2026-12-06T00:00:0${index}Z` },
  }));
  sendFrame(bridge, snapshotFrame(shellSubId, threads));
  assert.equal(lastState(watchPackets).total, 7);
  assert.equal(lastState(watchPackets).page, 1);
  assert.equal(lastState(watchPackets).hasMore, true);

  bridge.handleWatchMessage({ v: 2, t: "page", page: 3 });
  const page3 = lastState(watchPackets);
  assert.equal(page3.page, 3);
  assert.equal(page3.total, 7);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.items.length, 1);
});

test("syncedAt only advances on real server frames", () => {
  const { bridge, frames, watchPackets } = createBridge();
  assert.equal(bridge.connect(), true);
  const shellSubId = frames[0].id;
  sendFrame(bridge, snapshotFrame(shellSubId, []));
  assert.equal(bridge.firstSnapshotSeen, true);

  // Pretend the last server confirmation was over a minute ago: a local push
  // must not fabricate freshness and hide an upstream outage.
  const stale = Date.now() - 61_000;
  bridge.syncedAt = stale;
  bridge.pushStateToWatch();
  const pushed = lastState(watchPackets);
  assert.equal(pushed.online, true);
  assert.equal(pushed.syncedAt, stale, "a local push must not mint freshness");

  // A real server frame is proof of life.
  sendFrame(bridge, { _tag: "Ping" });
  assert.ok(bridge.syncedAt > stale, "server activity refreshes syncedAt");
  assert.equal(lastState(watchPackets).online, true);

  // A watch sync on a stale link probes the server instead of re-stamping.
  bridge.syncedAt = stale;
  const sentBefore = frames.length;
  bridge.handleWatchMessage({ v: 2, t: "sync" });
  assert.ok(
    frames.slice(sentBefore).some((frame) => frame._tag === "Ping"),
    "watch sync probes a stale upstream",
  );
  assert.equal(lastState(watchPackets).syncedAt, stale, "sync push reports the real server time");
});
