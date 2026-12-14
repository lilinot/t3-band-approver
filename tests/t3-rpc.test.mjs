import assert from "node:assert/strict";
import test from "node:test";

import {
  T3ApprovalClient,
  exchangePairingCode,
  normalizeT3Endpoints,
} from "../astrobox-plugin/src/t3-rpc.js";

function startClient() {
  const frames = [];
  const failures = [];
  const decisions = [];
  let snapshotsSeen = 0;
  const client = new T3ApprovalClient({
    sendFrame: (text) => frames.push(JSON.parse(text)),
    onProtocolFailure: (message) => failures.push(message),
    onDecisionResult: (result) => decisions.push(result),
    onSnapshotSeen: () => {
      snapshotsSeen += 1;
    },
  });
  client.start();
  return {
    client,
    frames,
    failures,
    decisions,
    subscription: frames[0].id,
    snapshots: () => snapshotsSeen,
  };
}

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

test("Effect RPC acknowledges each Shell chunk and responds to ping", () => {
  const { client, frames, subscription } = startClient();
  client.handleTextFrame(JSON.stringify([
    { _tag: "Chunk", requestId: subscription, values: [{ kind: "snapshot", snapshot: { threads: [] } }] },
    { _tag: "Chunk", requestId: subscription, values: [{ kind: "project.removed", projectId: "project" }] },
    { _tag: "Chunk", requestId: "unrelated", values: [] },
    { _tag: "Ping" },
    { _tag: "Pong" },
  ]));
  assert.deepEqual(frames.slice(1), [
    { _tag: "Ack", requestId: subscription },
    { _tag: "Ack", requestId: subscription },
    { _tag: "Pong" },
  ]);
});

test("Effect RPC surfaces shell exit, socket defect, and approval failure causes", () => {
  const { client, frames, failures, decisions, subscription } = startClient();
  const failure = (message) => ({ _tag: "Failure", cause: [{ _tag: "Fail", error: { message } }] });
  client.respond({ threadId: "thread", requestId: "approval", decision: "decline", opId: "op-9" });
  client.handleTextFrame(JSON.stringify({ _tag: "Exit", requestId: frames.at(-1).id, exit: failure("No pending request") }));
  client.handleTextFrame(JSON.stringify({ _tag: "Exit", requestId: subscription, exit: failure("Denied by environment") }));
  client.handleTextFrame(JSON.stringify({ _tag: "Defect", defect: { message: "Bad frame" } }));
  assert.deepEqual(decisions, [{
    requestId: "approval",
    threadId: "thread",
    opId: "op-9",
    ok: false,
    decision: "decline",
    message: "No pending request",
  }]);
  assert.deepEqual(failures, ["Denied by environment", "Bad frame"]);
});

test("respond sends only explicit decisions and carries opId through the result", () => {
  const { client, frames } = startClient();
  const commandId = client.respond({
    threadId: "thread",
    requestId: "approval",
    decision: "accept",
    opId: "op-1",
  });
  assert.match(commandId, /^band-/);
  const request = frames.at(-1);
  assert.equal(request.tag, "orchestration.dispatchCommand");
  assert.equal(request.payload.type, "runtime-request.respond");
  assert.equal(request.payload.decision, "accept");
  assert.equal("acceptForSession" in request.payload, false);
  assert.equal("acceptAlways" in request.payload, false);
});

test("Shell keeps approvals on project-only snapshots and discards stale projections", () => {
  const { client, frames, subscription, snapshots } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const chunk = (...values) => send({ _tag: "Chunk", requestId: subscription, values });
  const thread = (id) => ({ id: "thread", pendingRuntimeRequest: { id, kind: "command" } });
  const projection = () => frames.filter((frame) => frame.tag === "orchestration.getThreadProjection").at(-1).id;
  const detail = (requestId, prompt) => ({ item: { type: "approval_request", requestId, requestKind: "command", prompt } });
  const resolve = (requestId, item) => send({ _tag: "Exit", requestId, exit: {
    _tag: "Success", value: { runtimeRequests: [], visibleTurnItems: [item], turnItems: [] },
  } });

  chunk({ kind: "snapshot", snapshot: { threads: [thread("old")] } });
  assert.equal(snapshots(), 1);
  const stale = projection();
  chunk({ kind: "snapshot", snapshot: { threads: [] }, resolvedRepositoryIdentityRoots: ["repo"] });
  assert.equal(client.getPendingApprovals()[0].requestId, "old");
  assert.equal(snapshots(), 1);
  chunk({ kind: "thread.updated", location: "active", thread: thread("new") });
  const current = projection();
  assert.notEqual(current, stale);
  resolve(stale, detail("old", "old prompt"));
  assert.equal(client.getPendingApprovals()[0].detailReady, false);
  resolve(current, detail("new", "new prompt"));
  assert.equal(client.getPendingApprovals()[0].prompt, "new prompt");
  chunk({ kind: "snapshot", snapshot: { threads: [] } });
  assert.deepEqual(client.getPendingApprovals(), []);
});

test("a roots payload that still carries threads is a real snapshot", () => {
  const { client, subscription, snapshots } = startClient();
  client.handleTextFrame(JSON.stringify({
    _tag: "Chunk",
    requestId: subscription,
    values: [{
      kind: "snapshot",
      snapshot: {
        threads: [{ id: "thr_live", title: "Live", pendingRuntimeRequest: { id: "req_live", kind: "command" } }],
      },
      resolvedRepositoryIdentityRoots: ["repo"],
    }],
  }));
  assert.equal(client.getPendingApprovals()[0].requestId, "req_live");
  assert.equal(snapshots(), 1);

  client.handleTextFrame(JSON.stringify({
    _tag: "Chunk",
    requestId: subscription,
    values: [{
      kind: "snapshot",
      snapshot: { threads: [] },
      resolvedRepositoryIdentityRoots: ["repo"],
    }],
  }));
  assert.equal(client.getPendingApprovals()[0].requestId, "req_live");
  assert.equal(snapshots(), 1);
});

test("composite (threadId, requestId) keys keep same requestId isolated across threads", () => {
  const { client, frames, subscription } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const chunk = (...values) => send({ _tag: "Chunk", requestId: subscription, values });
  const projectionFor = (threadId) =>
    frames
      .filter((f) => f.tag === "orchestration.getThreadProjection" && f.payload?.threadId === threadId)
      .at(-1)?.id;
  const resolve = (requestId, prompt) =>
    send({ _tag: "Exit", requestId, exit: { _tag: "Success", value: {
      runtimeRequests: [],
      visibleTurnItems: [{ item: { type: "approval_request", requestId: "req_dup", requestKind: "command", prompt } }],
      turnItems: [],
    } } });

  chunk({ kind: "snapshot", snapshot: { threads: [
    { id: "thr_a", title: "A", pendingRuntimeRequest: { id: "req_dup", kind: "command" } },
    { id: "thr_b", title: "B", pendingRuntimeRequest: { id: "req_dup", kind: "command" } },
  ] } });
  const projA = projectionFor("thr_a");
  const projB = projectionFor("thr_b");
  assert.notEqual(projA, projB);

  resolve(projA, "prompt for A");
  resolve(projB, "prompt for B");

  const byThread = Object.fromEntries(client.getPendingApprovals().map((a) => [a.threadId, a.prompt]));
  assert.equal(byThread.thr_a, "prompt for A");
  assert.equal(byThread.thr_b, "prompt for B");
});

test("userOnly is the strict OR of pending, detail and user_input kind", () => {
  const { client, frames, subscription } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const chunk = (...values) => send({ _tag: "Chunk", requestId: subscription, values });
  const projectionFor = (threadId) =>
    frames
      .filter((f) => f.tag === "orchestration.getThreadProjection" && f.payload?.threadId === threadId)
      .at(-1)?.id;
  const resolveUserOnly = (requestId, requestKind) =>
    send({ _tag: "Exit", requestId, exit: { _tag: "Success", value: {
      runtimeRequests: [],
      visibleTurnItems: [{ item: { type: "approval_request", requestId: "req_x", requestKind, userOnly: true } }],
      turnItems: [],
    } } });

  chunk({ kind: "snapshot", snapshot: { threads: [
    { id: "thr_pending", pendingRuntimeRequest: { id: "req_x", kind: "command", userOnly: true } },
    { id: "thr_detail", pendingRuntimeRequest: { id: "req_x", kind: "command" } },
    { id: "thr_kind", pendingRuntimeRequest: { id: "req_x", kind: "user_input" } },
  ] } });
  resolveUserOnly(projectionFor("thr_detail"), "command");
  resolveUserOnly(projectionFor("thr_kind"), "command");

  const byThread = Object.fromEntries(client.getPendingApprovals().map((a) => [a.threadId, a.userOnly]));
  assert.equal(byThread.thr_pending, true);
  assert.equal(byThread.thr_detail, true);
  assert.equal(byThread.thr_kind, true);
});

test("a missing createdAt resolves to one stable timestamp across re-reads", () => {
  const { client, subscription } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const snapshot = () => send({ _tag: "Chunk", requestId: subscription, values: [{
    kind: "snapshot",
    snapshot: { threads: [{ id: "thr", pendingRuntimeRequest: { id: "req_no_ts", kind: "command" } }] },
  }] });

  snapshot();
  const first = client.getPendingApprovals()[0].createdAtMs;
  snapshot();
  snapshot();
  const third = client.getPendingApprovals()[0].createdAtMs;
  assert.ok(Number.isFinite(first) && first > 0);
  assert.equal(third, first);
});

test("userOnly is OR-merged across every matching detail list", () => {
  const { client, frames, subscription } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const chunk = (...values) => send({ _tag: "Chunk", requestId: subscription, values });
  const projectionFor = (threadId) =>
    frames
      .filter((f) => f.tag === "orchestration.getThreadProjection" && f.payload?.threadId === threadId)
      .at(-1)?.id;

  chunk({ kind: "snapshot", snapshot: { threads: [
    { id: "thr_multi", pendingRuntimeRequest: { id: "req_multi", kind: "command" } },
  ] } });

  // The first matching entry (visibleTurnItems) is not userOnly, but the same
  // request appears again in runtimeRequests with userOnly:true. The strict OR
  // must win; an early return on the first hit would leak it to the band.
  send({ _tag: "Exit", requestId: projectionFor("thr_multi"), exit: { _tag: "Success", value: {
    runtimeRequests: [{ requestId: "req_multi", userOnly: true }],
    visibleTurnItems: [{ item: {
      type: "approval_request",
      requestId: "req_multi",
      requestKind: "command",
      prompt: "dangerous",
      userOnly: false,
    } }],
    turnItems: [],
  } } });

  const [approval] = client.getPendingApprovals();
  assert.equal(approval.requestId, "req_multi");
  assert.equal(approval.prompt, "dangerous");
  assert.equal(approval.userOnly, true);
});

test("a first valid createdAt survives later updates that omit it", () => {
  const { client, subscription } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const chunk = (...values) => send({ _tag: "Chunk", requestId: subscription, values });

  chunk({ kind: "snapshot", snapshot: { threads: [{
    id: "thr_ts",
    pendingRuntimeRequest: { id: "req_ts", kind: "command", createdAt: "2026-01-02T03:04:05.000Z" },
  }] } });
  const expected = Date.parse("2026-01-02T03:04:05.000Z");
  assert.equal(client.getPendingApprovals()[0].createdAtMs, expected);

  // A later thread.updated drops createdAt; the original timestamp must be
  // retained so the derived revision never drifts.
  chunk({ kind: "thread.updated", thread: {
    id: "thr_ts",
    pendingRuntimeRequest: { id: "req_ts", kind: "command" },
  } });
  assert.equal(client.getPendingApprovals()[0].createdAtMs, expected);
});
