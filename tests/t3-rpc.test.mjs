import assert from "node:assert/strict";
import test from "node:test";
import { T3ApprovalClient } from "../astrobox-plugin/src/t3-rpc.js";

function startClient() {
  const frames = [];
  const failures = [];
  const decisions = [];
  const client = new T3ApprovalClient({
    sendFrame: (text) => frames.push(JSON.parse(text)),
    onProtocolFailure: (message) => failures.push(message),
    onDecisionResult: (result) => decisions.push(result),
  });
  client.start();
  return { client, frames, failures, decisions, subscription: frames[0].id };
}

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
  client.respond({ threadId: "thread", requestId: "approval", decision: "decline" });
  client.handleTextFrame(JSON.stringify({ _tag: "Exit", requestId: frames.at(-1).id, exit: failure("No pending request") }));
  client.handleTextFrame(JSON.stringify({ _tag: "Exit", requestId: subscription, exit: failure("Denied by environment") }));
  client.handleTextFrame(JSON.stringify({ _tag: "Defect", defect: { message: "Bad frame" } }));
  assert.deepEqual(decisions, [{ requestId: "approval", ok: false, decision: "decline", message: "No pending request" }]);
  assert.deepEqual(failures, ["Denied by environment", "Bad frame"]);
});

test("Shell keeps approvals on project-only snapshots and discards stale projections", () => {
  const { client, frames, subscription } = startClient();
  const send = (frame) => client.handleTextFrame(JSON.stringify(frame));
  const chunk = (...values) => send({ _tag: "Chunk", requestId: subscription, values });
  const thread = (id) => ({ id: "thread", pendingRuntimeRequest: { id, kind: "command" } });
  const projection = () => frames.filter((frame) => frame.tag === "orchestration.getThreadProjection").at(-1).id;
  const detail = (requestId, prompt) => ({ item: { type: "approval_request", requestId, requestKind: "command", prompt } });
  const resolve = (requestId, item) => send({ _tag: "Exit", requestId, exit: {
    _tag: "Success", value: { runtimeRequests: [], visibleTurnItems: [item], turnItems: [] },
  } });

  chunk({ kind: "snapshot", snapshot: { threads: [thread("old")] } });
  const stale = projection();
  chunk({ kind: "snapshot", snapshot: { threads: [] }, resolvedRepositoryIdentityRoots: ["repo"] });
  assert.equal(client.getPendingApprovals()[0].requestId, "old");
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
