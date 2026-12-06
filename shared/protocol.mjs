/**
 * Shared compact JSON protocol between:
 *   - Xiaomi Smart Band 10 Pro Vela QuickApp (`com.t3band.approver`)
 *   - Android AstroBox API Level 4 plugin (`T3 Band Approver`)
 *
 * Keep state snapshots within a conservative 1.5 KB UTF-8 application budget.
 */

export const WATCH_APP_PACKAGE = "com.t3band.approver";
export const PROTOCOL_VERSION = 1;

export const MAX_ITEMS_PER_SYNC = 8;
export const MAX_STATE_BYTES = 1500;
export const MAX_TITLE_LEN = 28;
export const MAX_SUMMARY_LEN = 180;
export const MAX_REASON_LEN = 80;

/**
 * Valid T3 Code approval decisions (`ProviderApprovalDecision` in @t3tools/contracts).
 */
export const VALID_DECISIONS = new Set([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);

/**
 * Truncate text safely for small wrist screens and BLE packets.
 * @param {unknown} value
 * @param {number} maxLen
 * @returns {string}
 */
export function truncateText(value, maxLen) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Normalize an approval item before sending to the band.
 * @param {object} item
 * @returns {object}
 */
export function compactApprovalItem(item) {
  return {
    id: String(item.requestId ?? item.id ?? ""),
    tid: String(item.threadId ?? item.tid ?? ""),
    t: truncateText(item.threadTitle || item.t || "未命名线程", MAX_TITLE_LEN),
    k: String(item.requestKind || item.k || "permission"),
    p: truncateText(item.prompt || item.p || "请求执行操作", MAX_SUMMARY_LEN),
    r: truncateText(item.reason || item.r || "", MAX_REASON_LEN),
    risk: item.risk === "high" || item.risk === "medium" ? item.risk : "low",
    riskNote: truncateText(item.riskNote || "", 40),
    blocked: Boolean(item.blocked),
    userOnly: Boolean(item.userOnly),
    ts: Number(item.createdAtMs || item.ts || Date.now()),
  };
}

/**
 * Encode phone -> band snapshot payload.
 * @param {{ connected: boolean, items: object[], envLabel?: string, error?: string }} state
 * @returns {string}
 */
export function encodeStateSync(state) {
  const items = Array.isArray(state.items)
    ? state.items.slice(0, MAX_ITEMS_PER_SYNC).map(compactApprovalItem)
    : [];
  const packet = {
    v: PROTOCOL_VERSION,
    op: "state",
    ok: Boolean(state.connected),
    env: truncateText(state.envLabel || "T3 Connect", 20),
    err: truncateText(state.error || "", 60),
    total: Array.isArray(state.items) ? state.items.length : 0,
    items,
  };
  const encoder = new TextEncoder();
  let payload = JSON.stringify(packet);
  while (items.length && encoder.encode(payload).length > MAX_STATE_BYTES) {
    items.pop();
    payload = JSON.stringify(packet);
  }
  return payload;
}

/**
 * Encode phone -> band action acknowledgement.
 * @param {{ requestId: string, ok: boolean, decision?: string, message?: string }} ack
 * @returns {string}
 */
export function encodeDecisionAck(ack) {
  return JSON.stringify({
    v: PROTOCOL_VERSION,
    op: "ack",
    id: String(ack.requestId || ""),
    ok: Boolean(ack.ok),
    d: ack.decision || "",
    msg: truncateText(ack.message || "", 50),
  });
}

/**
 * Parse band -> phone message safely.
 * Expected ops:
 *   - `{ v: 1, op: "sync" }`
 *   - `{ v: 1, op: "ping" }`
 *   - `{ v: 1, op: "decide", id: "<requestId>", tid: "<threadId>", d: "accept"|"acceptForSession"|"decline" }`
 * @param {string | object} raw
 * @returns {object | null}
 */
export function parseWatchMessage(raw) {
  let msg = raw;
  if (typeof raw === "string") {
    try {
      msg = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!msg || typeof msg !== "object") return null;

  if (msg.op === "sync" || msg.op === "ping") {
    return { op: msg.op };
  }

  if (msg.op === "decide") {
    const requestId = typeof msg.id === "string" ? msg.id.trim() : "";
    const threadId = typeof msg.tid === "string" ? msg.tid.trim() : "";
    const decision = typeof msg.d === "string" ? msg.d.trim() : "";
    if (!requestId || !threadId || !VALID_DECISIONS.has(decision)) {
      return null;
    }
    return {
      op: "decide",
      requestId,
      threadId,
      decision,
    };
  }

  return null;
}
