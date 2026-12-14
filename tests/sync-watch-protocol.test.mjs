import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { buildWatchProtocolSource } from "../scripts/sync-watch-protocol.mjs";
import {
  MAX_STATE_BYTES,
  PROTOCOL_VERSION,
  VALID_WATCH_DECISIONS,
  WATCH_APP_PACKAGE,
} from "../shared/protocol.mjs";

const generatedPath = new URL("../watch-app/src/common/protocol.js", import.meta.url);

test("watch-app protocol module is byte-for-byte generated from shared/protocol.mjs", () => {
  const onDisk = readFileSync(generatedPath, "utf8");
  assert.equal(onDisk, buildWatchProtocolSource(), "run node scripts/sync-watch-protocol.mjs");
});

test("generated module carries the V2 contract and no session approvals", () => {
  const source = readFileSync(generatedPath, "utf8");
  assert.match(source, /AUTO-GENERATED/);
  assert.ok(source.includes(`PROTOCOL_VERSION = ${PROTOCOL_VERSION}`));
  assert.ok(source.includes(JSON.stringify(WATCH_APP_PACKAGE)));
  assert.ok(source.includes(`MAX_STATE_BYTES = ${MAX_STATE_BYTES}`));
  assert.ok(source.includes(JSON.stringify(VALID_WATCH_DECISIONS)));
  assert.equal(source.includes("acceptForSession"), false);
  assert.equal(source.includes("acceptAlways"), false);
});
