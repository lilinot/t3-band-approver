import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { assessApprovalRisk, tokenizeCommand } from "../shared/safety.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/safety-vectors.json", import.meta.url), "utf8"),
);

test("safety vectors: every case matches the fail-closed expectation", () => {
  assert.ok(vectors.length >= 25, "fixture must cover at least 25 cases");
  for (const vector of vectors) {
    const result = assessApprovalRisk(vector.request);
    assert.equal(result.risk, vector.expect.risk, `${vector.name}: risk`);
    assert.equal(
      result.allowWatchApprove,
      vector.expect.allowWatchApprove,
      `${vector.name}: allowWatchApprove`,
    );
    assert.equal(result.blocked, vector.expect.blocked, `${vector.name}: blocked`);
    assert.equal(result.blocked, !result.allowWatchApprove, `${vector.name}: blocked mirror`);
    assert.equal(typeof result.riskNote, "string", `${vector.name}: riskNote`);
    assert.ok(Array.isArray(result.reasons), `${vector.name}: reasons array`);
    assert.ok(result.reasons.length > 0, `${vector.name}: reasons non-empty`);
    assert.equal(typeof result.truncated, "boolean", `${vector.name}: truncated`);
  }
});

test("legacy policy overrides can never relax the fail-closed policy", () => {
  for (const vector of vectors.filter((item) => item.expect.allowWatchApprove === false)) {
    const result = assessApprovalRisk(vector.request, {
      blockHighRiskOnWatch: false,
      allowAll: true,
      allowWatchApprove: true,
    });
    assert.equal(result.allowWatchApprove, false, vector.name);
    assert.equal(result.blocked, true, vector.name);
  }
});

test("tokenizeCommand handles quoting and rejects malformed commands", () => {
  assert.deepEqual(tokenizeCommand('git commit -m "hello world"'), {
    ok: true,
    args: ["git", "commit", "-m", "hello world"],
  });
  assert.deepEqual(tokenizeCommand("echo 'a b'"), { ok: true, args: ["echo", "a b"] });
  assert.deepEqual(tokenizeCommand('echo "unterminated'), {
    ok: false,
    code: "unclosed_quote",
  });
  assert.deepEqual(tokenizeCommand("   "), { ok: false, code: "empty_command" });
});

test("truncated, userOnly and file-change requests never allow wrist approval", () => {
  for (const request of [
    { requestKind: "command", prompt: "git status", truncated: true },
    { requestKind: "command", prompt: "git status", trunc: true },
    { requestKind: "command", prompt: "git status", userOnly: true },
    { requestKind: "command", prompt: "git status", detailReady: false },
    { requestKind: "file-change", prompt: "git status" },
    { requestKind: "unknown-kind", prompt: "git status" },
    { prompt: "git status" },
  ]) {
    const result = assessApprovalRisk(request);
    assert.equal(result.allowWatchApprove, false, JSON.stringify(request));
    assert.equal(result.blocked, true, JSON.stringify(request));
    assert.equal(result.risk, "high", JSON.stringify(request));
  }
});
