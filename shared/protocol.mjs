/**
 * Protocol V2 single source of truth between:
 *   - Xiaomi Smart Band 10 Pro Vela QuickApp (`com.t3band.approver`)
 *   - Android AstroBox API Level 4 plugin (`T3 Band Approver`)
 *
 * V2 is intentionally small and strict:
 *   - Watch decisions are only `accept` and `decline`.
 *   - Every decision carries an immutable item revision and a unique op id.
 *   - State packets are paginated inside a 1500-byte UTF-8 budget.
 */

export const PROTOCOL_VERSION = 2;
export const WATCH_APP_PACKAGE = "com.t3band.approver";

export const MAX_STATE_BYTES = 1500;
export const MAX_TITLE_LEN = 28;
export const MAX_SUMMARY_LEN = 180;
export const MAX_REASON_LEN = 80;
export const MAX_ID_BYTES = 24;
export const MAX_KIND_LEN = 24;
export const MAX_PAGE_SIZE = 8;
export const DEFAULT_PAGE_SIZE = 3;

export const VALID_WATCH_DECISIONS = Object.freeze(["accept", "decline"]);

export const ACK_STATUSES = Object.freeze([
  "applied",
  "already_resolved",
  "expired",
  "rejected",
  "failed",
]);

/**
 * FNV-1a 64-bit constants, split into two unsigned 32-bit halves so the same
 * algorithm can be implemented without BigInt in Vela and with ULong in Kotlin.
 */
const FNV64_OFFSET_HI = 0xcbf29ce4;
const FNV64_OFFSET_LO = 0x84222325;
const FNV64_PRIME_HI = 0x00000100;
const FNV64_PRIME_LO = 0x000001b3;

function utf8Bytes(value) {
  const text = String(value ?? "");
  const bytes = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }

    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

export function utf8Length(value) {
  return utf8Bytes(value).length;
}

function hex8(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

function multiply64(hi, lo, phi, plo) {
  const a0 = lo & 0xffff;
  const a1 = lo >>> 16;
  const a2 = hi & 0xffff;
  const a3 = hi >>> 16;
  const b0 = plo & 0xffff;
  const b1 = plo >>> 16;
  const b2 = phi & 0xffff;
  const b3 = phi >>> 16;

  let c0 = a0 * b0;
  let c1 = a1 * b0 + a0 * b1 + (c0 >>> 16);
  c0 &= 0xffff;
  let c2 = a2 * b0 + a1 * b1 + a0 * b2 + (c1 >>> 16);
  c1 &= 0xffff;
  let c3 = a3 * b0 + a2 * b1 + a1 * b2 + a0 * b3 + (c2 >>> 16);
  c2 &= 0xffff;
  c3 &= 0xffff;

  return {
    hi: ((c3 & 0xffff) << 16) | (c2 & 0xffff),
    lo: ((c1 & 0xffff) << 16) | (c0 & 0xffff),
  };
}

/**
 * FNV-1a 64-bit over UTF-8 bytes, rendered as two 32-bit hex segments.
 * This is dependency-free and byte-for-byte reproducible in Kotlin.
 */
export function fnv1a64Hex(value) {
  let hi = FNV64_OFFSET_HI;
  let lo = FNV64_OFFSET_LO;
  for (const byte of utf8Bytes(value)) {
    lo ^= byte;
    const next = multiply64(hi, lo, FNV64_PRIME_HI, FNV64_PRIME_LO);
    hi = next.hi;
    lo = next.lo;
  }
  return `${hex8(hi)}${hex8(lo)}`;
}

function normalizeRisk(value) {
  return value === "high" || value === "medium" ? value : "low";
}

function normalizeBool(value) {
  return value === true || value === 1 || value === "1";
}

function normalizeTimestamp(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function normalizeInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Collapse whitespace and truncate to at most `maxLen` UTF-16 code units.
 * The cut never splits a surrogate pair, so emoji remain valid.
 */
export function truncateTextInfo(value, maxLen) {
  if (typeof value !== "string") return { text: "", truncated: false };
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (maxLen <= 0) return { text: "", truncated: cleaned.length > 0 };
  if (cleaned.length <= maxLen) return { text: cleaned, truncated: false };

  let cut = maxLen - 1;
  if (cut > 0 && cut < cleaned.length && isHighSurrogate(cleaned.charCodeAt(cut - 1))) {
    cut -= 1;
  }
  return { text: `${cleaned.slice(0, cut)}…`, truncated: true };
}

export function truncateText(value, maxLen) {
  return truncateTextInfo(value, maxLen).text;
}

function truncateUtf8(value, maxBytes, ellipsis = "…") {
  const text = String(value ?? "");
  if (utf8Length(text) <= maxBytes) return text;
  const ellipsisBytes = utf8Length(ellipsis);
  if (maxBytes <= ellipsisBytes) return ellipsis.slice(0, 0);

  let out = "";
  let used = 0;
  for (const ch of Array.from(text)) {
    const bytes = utf8Length(ch);
    if (used + bytes > maxBytes - ellipsisBytes) break;
    out += ch;
    used += bytes;
  }
  return `${out}${ellipsis}`;
}

/**
 * Stable, replay-safe short key for an id/tid. Long values are mapped to a
 * deterministic bounded `~<23 hex>` key (24 UTF-8 bytes by default); the
 * bridge resolves it back by recomputing the same mapping for the current
 * pending items.
 */
export function compactKey(value, maxBytes = MAX_ID_BYTES) {
  const text = String(value ?? "");
  if (utf8Length(text) <= maxBytes) return text;
  return `~${fnv1a64Hex(text).slice(0, Math.max(1, maxBytes - 1))}`;
}

/**
 * Immutable revision covering every field that changes the user-visible
 * meaning of an approval. A stale wrist decision is rejected by the bridge.
 */
export function computeItemRevision(item) {
  const source = item && typeof item === "object" ? item : {};
  const fields = [
    String(source.id ?? source.requestId ?? ""),
    String(source.tid ?? source.threadId ?? ""),
    String(source.requestKind ?? source.k ?? "permission"),
    String(source.prompt ?? source.p ?? ""),
    String(source.reason ?? source.r ?? ""),
    normalizeRisk(source.risk),
    normalizeBool(source.allowWatchApprove ?? !source.blocked) ? "1" : "0",
    normalizeBool(source.truncated ?? source.trunc) ? "1" : "0",
    String(normalizeTimestamp(source.ts ?? source.createdAtMs)),
  ];

  let canonical = "";
  for (const field of fields) {
    canonical += `${field.length}:${field}\u001f`;
  }
  return fnv1a64Hex(canonical);
}

export function watchActsFor(item) {
  const source = item && typeof item === "object" ? item : {};
  if (source.userOnly === true) return [];
  if (source.allowWatchApprove === true) return ["accept", "decline"];
  return ["decline"];
}

export function compactApprovalItem(item) {
  const source = item && typeof item === "object" ? item : {};
  const promptInfo = truncateTextInfo(
    String(source.prompt ?? source.p ?? "请求执行操作"),
    MAX_SUMMARY_LEN,
  );
  const title = truncateText(
    String(source.threadTitle ?? source.title ?? source.t ?? "未命名线程"),
    MAX_TITLE_LEN,
  );
  const reason = truncateText(String(source.reason ?? source.r ?? ""), MAX_REASON_LEN);
  const kind = truncateText(String(source.requestKind ?? source.k ?? "permission"), MAX_KIND_LEN);
  const risk = normalizeRisk(source.risk);
  const truncated =
    promptInfo.truncated ||
    source.truncated === true ||
    source.trunc === true;

  return {
    id: compactKey(source.requestId ?? source.id ?? ""),
    tid: compactKey(source.threadId ?? source.tid ?? ""),
    rev: computeItemRevision(source),
    k: kind,
    title,
    p: promptInfo.text,
    trunc: truncated,
    r: reason,
    risk,
    riskNote: truncateText(String(source.riskNote ?? ""), 48),
    acts: watchActsFor(source),
    ts: normalizeTimestamp(source.ts ?? source.createdAtMs),
  };
}

function shrinkItem(item, level) {
  if (level <= 0) return item;
  const next = { ...item, trunc: true };
  if (level === 1) {
    next.title = truncateText(next.title, 16);
    next.p = truncateText(next.p, 60);
    next.r = truncateText(next.r, 24);
    next.riskNote = truncateText(next.riskNote, 16);
  } else if (level === 2) {
    next.title = "";
    next.p = truncateText(next.p, 20);
    next.r = "";
    next.riskNote = "";
  } else {
    next.title = "";
    next.p = "";
    next.r = "";
    next.riskNote = "";
  }
  // Once the summary no longer fits the byte budget, the band must not offer
  // approval for a command it can no longer display in full.
  if (Array.isArray(next.acts) && next.acts.includes("accept")) {
    next.acts = ["decline"];
  }
  return next;
}

function placeholderFor(item) {
  const compact = compactApprovalItem(item);
  return {
    id: compact.id,
    tid: compact.tid,
    rev: compact.rev,
    k: compact.k,
    title: "",
    p: "",
    trunc: true,
    r: "",
    risk: compact.risk,
    riskNote: "",
    acts: [],
    ts: compact.ts,
  };
}

/**
 * Build one phone -> band state page.
 *
 * Pagination is fixed by `pageSize`; all items in the requested page are kept
 * even when the byte budget is tight (details are shrunk instead). A single
 * oversized item becomes a visible placeholder rather than an empty page.
 */
export function buildStatePacket({
  online = false,
  syncedAt = 0,
  seq = 0,
  items = [],
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  maxBytes = MAX_STATE_BYTES,
  env = "",
  err = "",
} = {}) {
  const allItems = Array.isArray(items) ? items : [];
  const total = allItems.length;
  const size = normalizeInt(pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(total / size));
  const currentPage = normalizeInt(page, 1, 1, totalPages);
  const offset = (currentPage - 1) * size;

  let pageItems = allItems.slice(offset, offset + size).map(compactApprovalItem);
  if (pageItems.length === 0 && total > 0) {
    pageItems = [placeholderFor(allItems[0])];
  }

  const baseFields = {
    v: PROTOCOL_VERSION,
    t: "state",
    online: Boolean(online),
    syncedAt: normalizeTimestamp(syncedAt),
    seq: normalizeInt(seq, 0, 0, Number.MAX_SAFE_INTEGER),
    page: currentPage,
    pageSize: size,
    total,
  };

  // hasMore is derived from how many items this page actually returns, so a
  // budget-forced placeholder (fewer items than the page slice) still signals
  // that more pending approvals remain. Key order is kept identical to the
  // on-wire contract: hasMore before optional env/err and items.
  const packetFor = (items) => {
    const packet = { ...baseFields, hasMore: offset + items.length < total };
    if (env) packet.env = truncateText(String(env), 20);
    if (err) packet.err = truncateText(String(err), 60);
    packet.items = items;
    return packet;
  };

  let packet = packetFor(pageItems);
  if (utf8Length(JSON.stringify(packet)) <= maxBytes) return packet;

  for (let level = 1; level <= 3; level += 1) {
    pageItems = pageItems.map((item) => shrinkItem(item, level));
    packet = packetFor(pageItems);
    if (utf8Length(JSON.stringify(packet)) <= maxBytes) return packet;
  }

  pageItems = [placeholderFor(allItems[offset] ?? allItems[0])];
  packet = packetFor(pageItems);
  // Hard budget invariant: never hand the band a page above its byte ceiling.
  if (utf8Length(JSON.stringify(packet)) > maxBytes) {
    throw new RangeError(
      `state packet exceeds budget: ${utf8Length(JSON.stringify(packet))} > ${maxBytes}`,
    );
  }
  return packet;
}

/**
 * Build one phone -> band acknowledgement.
 * `status` is a strict enum; an expired request is never reported as success.
 */
export function buildAckPacket({ id = "", rev = "", opId = "", status, msg = "" } = {}) {
  if (!ACK_STATUSES.includes(status)) {
    throw new RangeError(`invalid ack status: ${status}`);
  }
  const packet = {
    v: PROTOCOL_VERSION,
    t: "ack",
    id: String(id ?? ""),
    rev: String(rev ?? ""),
    opId: String(opId ?? ""),
    status,
  };
  if (msg) packet.msg = truncateText(String(msg), 60);
  return packet;
}

function fail(error) {
  return { ok: false, error };
}

/**
 * Parse a band -> phone message. Protocol V2 has exactly four message types.
 */
export function parseWatchMessage(raw) {
  let msg = raw;
  if (typeof raw === "string") {
    try {
      msg = JSON.parse(raw);
    } catch {
      return fail("invalid_json");
    }
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return fail("invalid_message");
  }
  if (msg.v !== PROTOCOL_VERSION) {
    return fail("unsupported_protocol_version");
  }

  if (msg.t === "sync") return { ok: true, type: "sync" };

  if (msg.t === "page") {
    const page = Number(msg.page);
    if (!Number.isInteger(page) || page < 1) return fail("invalid_page");
    return { ok: true, type: "page", page };
  }

  if (msg.t === "ping") {
    const n = Number(msg.n);
    if (!Number.isFinite(n)) return fail("invalid_ping");
    return { ok: true, type: "ping", n };
  }

  if (msg.t === "decide") {
    const id = typeof msg.id === "string" ? msg.id.trim() : "";
    const tid = typeof msg.tid === "string" ? msg.tid.trim() : "";
    const rev = typeof msg.rev === "string" ? msg.rev.trim().toLowerCase() : "";
    const decision = typeof msg.d === "string" ? msg.d.trim() : "";
    const opId = typeof msg.opId === "string" ? msg.opId.trim() : "";

    if (!id || !tid) return fail("invalid_message");
    if (!/^[0-9a-f]{16}$/.test(rev)) return fail("invalid_revision");
    if (!VALID_WATCH_DECISIONS.includes(decision)) return fail("invalid_decision");
    if (!opId) return fail("invalid_op_id");

    return {
      ok: true,
      type: "decide",
      requestId: id,
      threadId: tid,
      rev,
      decision,
      opId,
    };
  }

  return fail("invalid_message");
}
