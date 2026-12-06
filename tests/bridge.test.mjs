import test from "node:test";
import assert from "node:assert/strict";

import {
  WATCH_APP_PACKAGE,
  MAX_STATE_BYTES,
  encodeDecisionAck,
  encodeStateSync,
  parseWatchMessage,
  truncateText,
} from "../shared/protocol.mjs";
import { assessApprovalRisk } from "../shared/safety.mjs";
import {
  T3ApprovalClient,
  exchangePairingCode,
  normalizeT3Endpoints,
} from "../astrobox-plugin/src/t3-rpc.js";
import { T3BandBridge } from "../astrobox-plugin/src/bridge.js";

test("watch state caps encoded UTF-8 bytes while retaining the full pending count", () => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    requestId: `request-${i}`,
    threadId: `thread-${i}`,
    threadTitle: "项目".repeat(16),
    prompt: "核对".repeat(100),
    reason: "原因".repeat(45),
    riskNote: "风险".repeat(20),
  }));
  const payload = encodeStateSync({ connected: true, items });
  const packet = JSON.parse(payload);
  assert.ok(Buffer.byteLength(payload) <= MAX_STATE_BYTES);
  assert.ok(packet.items.length > 0 && packet.items.length < items.length);
  assert.equal(packet.total, items.length);
  assert.equal(packet.items[0].id, "request-0");
});

test("protocol: truncateText & parseWatchMessage validation", () => {
  assert.equal(truncateText("hello   world\nfrom   t3", 50), "hello world from t3");
  assert.equal(truncateText("abcdefghij", 5), "abcd…");

  assert.deepEqual(parseWatchMessage('{"v":1,"op":"sync"}'), { op: "sync" });
  assert.deepEqual(
    parseWatchMessage('{"v":1,"op":"decide","id":"req_1","tid":"thr_1","d":"accept"}'),
    { op: "decide", requestId: "req_1", threadId: "thr_1", decision: "accept" },
  );
  // Reject invalid decision
  assert.equal(
    parseWatchMessage('{"v":1,"op":"decide","id":"req_1","tid":"thr_1","d":"hack"}'),
    null,
  );
  assert.equal(parseWatchMessage("not-json"), null);

  const syncJson = JSON.parse(
    encodeStateSync({
      connected: true,
      envLabel: "Home PC",
      items: [{ requestId: "r1", threadId: "t1", threadTitle: "Fix Bug", prompt: "npm test" }],
    }),
  );
  assert.equal(syncJson.op, "state");
  assert.equal(syncJson.ok, true);
  assert.equal(syncJson.items.length, 1);
  assert.equal(syncJson.items[0].id, "r1");

  const ackJson = JSON.parse(
    encodeDecisionAck({ requestId: "r1", ok: true, decision: "accept", message: "ok" }),
  );
  assert.equal(ackJson.op, "ack");
  assert.equal(ackJson.ok, true);
});

test("safety: risk classification blocks destructive commands and userOnly cards", () => {
  const rmRf = assessApprovalRisk({
    requestKind: "command",
    prompt: "rm -rf ./dist /tmp/build",
  });
  assert.equal(rmRf.risk, "high");
  assert.equal(rmRf.blocked, true);

  const forcePush = assessApprovalRisk({
    requestKind: "command",
    prompt: "git push --force origin main",
  });
  assert.equal(forcePush.risk, "high");
  assert.equal(forcePush.blocked, true);

  const secretCard = assessApprovalRisk(
    {
      requestKind: "permission",
      prompt: "Provide sudo password",
      userOnly: true,
    },
    { blockHighRiskOnWatch: false },
  );
  assert.equal(secretCard.blocked, true);

  const safeTest = assessApprovalRisk({
    requestKind: "command",
    prompt: "npm test",
  });
  assert.equal(safeTest.risk, "medium");
  assert.equal(safeTest.blocked, false);

  const fileRead = assessApprovalRisk({
    requestKind: "file-read",
    prompt: "Read package.json",
  });
  assert.equal(fileRead.risk, "low");
  assert.equal(fileRead.blocked, false);
});

test("t3-rpc: normalizeT3Endpoints & exchangePairingCode", async () => {
  assert.deepEqual(normalizeT3Endpoints("abc.connect.t3.codes"), {
    httpBase: "https://abc.connect.t3.codes",
    wsUrl: "wss://abc.connect.t3.codes/ws?orchestrationProtocol=2",
  });
  assert.deepEqual(normalizeT3Endpoints("http://127.0.0.1:3773/ws"), {
    httpBase: "http://127.0.0.1:3773",
    wsUrl: "ws://127.0.0.1:3773/ws?orchestrationProtocol=2",
  });

  let capturedUrl = "";
  let capturedBody = "";
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = init.body;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          access_token: "t3_tok_123",
          token_type: "Bearer",
          scope: "orchestration:read orchestration:operate",
        }),
    };
  };

  const res = await exchangePairingCode("https://env1.connect.t3.codes/", "PAIR-999", mockFetch);
  assert.equal(capturedUrl, "https://env1.connect.t3.codes/oauth/token");
  assert.match(capturedBody, /subject_token=PAIR-999/);
  assert.match(capturedBody, /orchestration%3Aoperate/);
  assert.equal(res.accessToken, "t3_tok_123");
});

test("end-to-end bridge: T3 RPC approval -> watch notification & sync -> wrist decision -> cleared", () => {
  const sentWsFrames = [];
  const watchPackets = [];
  const notifications = [];
  const removedNotifications = [];
  const registeredListeners = [];

  const bridge = new T3BandBridge({
    wsConnect(opts) {
      assert.equal(opts.url, "wss://demo.connect.t3.codes/ws?orchestrationProtocol=2");
      assert.equal(opts.headers[0].value, "Bearer tok_demo");
      return { id: 42 };
    },
    wsSendText(_id, text) {
      sentWsFrames.push(JSON.parse(text));
    },
    wsClose() {},
    sendToWatch(addr, pkg, data) {
      watchPackets.push({ addr, pkg, data: JSON.parse(data) });
    },
    registerWatchRecv(addr, pkg) {
      registeredListeners.push({ addr, pkg });
    },
    sendNotification(addr, msg) {
      notifications.push({ addr, msg });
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

  assert.equal(bridge.connect(), true);
  assert.equal(registeredListeners.length, 1);
  assert.equal(registeredListeners[0].pkg, WATCH_APP_PACKAGE);

  // 1. Bridge should immediately subscribe to shell stream
  assert.equal(sentWsFrames[0].tag, "orchestration.subscribeShell");
  const shellSubId = sentWsFrames[0].id;

  // 2. Simulate T3 pushing snapshot with two pending approvals (one normal, one high-risk)
  const snapshotFrame = {
    _tag: "Chunk",
    requestId: shellSubId,
    values: [
      {
        kind: "snapshot",
        snapshot: {
          threads: [
            {
              id: "thr_safe",
              title: "Unit Tests",
              pendingRuntimeRequest: {
                id: "req_safe",
                kind: "command",
                createdAt: "2026-12-06T00:00:01Z",
              },
            },
            {
              id: "thr_danger",
              title: "Cleanup Script",
              pendingRuntimeRequest: {
                id: "req_danger",
                kind: "command",
                createdAt: "2026-12-06T00:00:02Z",
              },
            },
          ],
        },
      },
    ],
  };

  bridge.handleWsPluginEvent(
    JSON.stringify({ id: 42, type: "text", data: JSON.stringify(snapshotFrame) }),
  );

  // Should request projection details for both threads
  const projReqs = sentWsFrames.filter((f) => f.tag === "orchestration.getThreadProjection");
  assert.equal(projReqs.length, 2);
  assert.deepEqual(sentWsFrames.find((frame) => frame._tag === "Ack"), { _tag: "Ack", requestId: shellSubId });
  assert.ok(watchPackets.at(-1).data.items.every((item) => item.blocked));
  bridge.handleWatchMessage({ op: "decide", id: "req_danger", tid: "thr_danger", d: "accept" });
  assert.equal(watchPackets.at(-1).data.ok, false);
  assert.ok(sentWsFrames.every((frame) => frame.tag !== "orchestration.dispatchCommand"));

  // 3. Respond with thread projection details
  for (const req of projReqs) {
    const isDanger = req.payload.threadId === "thr_danger";
    const exitFrame = {
      _tag: "Exit",
      requestId: req.id,
      exit: {
        _tag: "Success",
        value: {
          runtimeRequests: [],
          turnItems: [
            {
              type: "approval_request",
              requestId: isDanger ? "req_danger" : "req_safe",
              requestKind: "command",
              prompt: isDanger ? "rm -rf ./production-db" : "npm test",
              reason: isDanger ? "Clean directory" : "Verify test suite",
              options: [{ decision: "accept", label: "Accept" }, { decision: "decline", label: "Decline" }],
            },
          ],
        },
      },
    };
    bridge.handleWsPluginEvent(
      JSON.stringify({ id: 42, type: "text", data: JSON.stringify(exitFrame) }),
    );
  }

  // Watch should have received updated state + focus notification
  const latestState = watchPackets.at(-1).data;
  assert.equal(latestState.op, "state");
  assert.equal(latestState.items.length, 2);
  assert.equal(latestState.items[0].p, "npm test");
  assert.equal(latestState.items[0].blocked, false);
  assert.equal(latestState.items[1].p, "rm -rf ./production-db");
  assert.equal(latestState.items[1].blocked, true);
  assert.ok(notifications.length >= 1);
  bridge.updateConfig({ enableFocusNotification: false });
  assert.equal(removedNotifications.length, 1);
  const notificationCount = notifications.length;
  bridge.updateConfig({ enableFocusNotification: true });
  assert.equal(notifications.length, notificationCount + 1);
  bridge.handleWatchMessage({ op: "decide", id: "req_safe", tid: "thr_safe", d: "acceptForSession" });
  assert.equal(watchPackets.at(-1).data.ok, false);
  assert.ok(sentWsFrames.every((frame) => frame.tag !== "orchestration.dispatchCommand"));

  // 4. Band tries to approve high-risk item -> MUST be blocked by bridge!
  bridge.handleWatchMessage(
    JSON.stringify({
      addr: "AA:BB:CC:DD:EE:FF",
      data: JSON.stringify({
        v: 1,
        op: "decide",
        id: "req_danger",
        tid: "thr_danger",
        d: "accept",
      }),
    }),
  );
  assert.equal(watchPackets.at(-1).data.op, "ack");
  assert.equal(watchPackets.at(-1).data.ok, false);
  assert.equal(
    sentWsFrames.filter((f) => f.tag === "orchestration.dispatchCommand").length,
    0,
  );

  // 5. Band declines high-risk item -> allowed!
  bridge.handleWatchMessage(
    JSON.stringify({
      v: 1,
      op: "decide",
      id: "req_danger",
      tid: "thr_danger",
      d: "decline",
    }),
  );
  const declineCmd = sentWsFrames.find(
    (f) => f.tag === "orchestration.dispatchCommand" && f.payload.requestId === "req_danger",
  );
  assert.ok(declineCmd);
  assert.equal(declineCmd.payload.type, "runtime-request.respond");
  assert.equal(declineCmd.payload.decision, "decline");

  // Server confirms decline
  bridge.handleWsPluginEvent(
    JSON.stringify({
      id: 42,
      type: "text",
      data: JSON.stringify({
        _tag: "Exit",
        requestId: declineCmd.id,
        exit: { _tag: "Success", value: {} },
      }),
    }),
  );

  // 6. Band approves safe item
  bridge.handleWatchMessage(
    JSON.stringify({
      v: 1,
      op: "decide",
      id: "req_safe",
      tid: "thr_safe",
      d: "accept",
    }),
  );
  const acceptCmd = sentWsFrames.find(
    (f) => f.tag === "orchestration.dispatchCommand" && f.payload.requestId === "req_safe",
  );
  assert.ok(acceptCmd);
  assert.equal(acceptCmd.payload.decision, "accept");

  // Server confirms accept -> queue becomes empty -> focus notification removed
  bridge.handleWsPluginEvent(
    JSON.stringify({
      id: 42,
      type: "text",
      data: JSON.stringify({
        _tag: "Exit",
        requestId: acceptCmd.id,
        exit: { _tag: "Success", value: {} },
      }),
    }),
  );

  assert.equal(bridge.getEnrichedApprovals().length, 0);
  assert.ok(removedNotifications.length >= 1);
});

test("a failed WebSocket send leaves the bridge offline and schedules reconnect once", () => {
  const states = [];
  const closed = [];
  const timers = [];
  const bridge = new T3BandBridge({
    wsConnect: () => ({ id: 42 }),
    wsSendText: () => { throw new Error("closed before subscribe"); },
    wsClose: (id) => closed.push(id),
    registerWatchRecv() {},
    sendToWatch: (_addr, _pkg, packet) => states.push(JSON.parse(packet)),
    setTimeout: (_delay, payload) => timers.push(payload),
  });
  bridge.updateConfig({ serverUrl: "https://example.test", accessToken: "test", deviceAddr: "band" });
  assert.equal(bridge.connect(), false);
  assert.equal(bridge.wsConnected, false);
  assert.deepEqual(closed, [42]);
  assert.deepEqual(timers, ["t3_reconnect"]);
  assert.equal(states.at(-1).ok, false);
  assert.match(states.at(-1).err, /closed before subscribe/);
  bridge.handleWsPluginEvent(JSON.stringify({
    eventName: "t3_ws", host: true, payload: JSON.stringify({ id: 42, type: "closed" }),
  }));
  assert.equal(timers.length, 1);
});

test("T3ApprovalClient handles live thread.updated clearing from mobile T3 app", () => {
  const frames = [];
  let snapshots = [];
  const client = new T3ApprovalClient({
    sendFrame: (s) => frames.push(JSON.parse(s)),
    onApprovalsChanged: (items) => {
      snapshots = items;
    },
  });
  client.start();
  const subId = frames[0].id;

  client.handleTextFrame(
    JSON.stringify({
      _tag: "Chunk",
      requestId: subId,
      values: [
        {
          kind: "thread.updated",
          sequence: 1,
          location: "active",
          thread: {
            id: "thr_1",
            title: "Mobile Sync Test",
            pendingRuntimeRequest: {
              id: "req_1",
              kind: "file-change",
              createdAt: "2026-12-06T00:01:00Z",
            },
          },
        },
      ],
    }),
  );
  assert.equal(snapshots.length, 1);

  // Approved on official T3 Mobile app -> server emits thread.updated with null pendingRuntimeRequest
  client.handleTextFrame(
    JSON.stringify({
      _tag: "Chunk",
      requestId: subId,
      values: [
        {
          kind: "thread.updated",
          sequence: 2,
          location: "active",
          thread: {
            id: "thr_1",
            title: "Mobile Sync Test",
            pendingRuntimeRequest: null,
          },
        },
      ],
    }),
  );
  assert.equal(snapshots.length, 0);
});
