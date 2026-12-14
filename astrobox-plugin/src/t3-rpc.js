/**
 * Minimal, dependency-free T3 Code Effect RPC (JSON over WebSocket) client.
 *
 * Matches `pingdotgg/t3code` contracts:
 *   - Endpoint: `wss://<tunnelHost>/ws?orchestrationProtocol=2`
 *   - Auth: `Authorization: Bearer <accessToken>`
 *   - Token exchange: `POST /oauth/token` with RFC 8693 token-exchange grant
 *   - RPC methods:
 *       - `orchestration.subscribeShell`
 *       - `orchestration.getThreadProjection`
 *       - `orchestration.dispatchCommand` (`runtime-request.respond`)
 */

export const T3_ORCHESTRATION_PROTOCOL_VERSION = "2";
export const T3_GRANT_TYPE_TOKEN_EXCHANGE =
  "urn:ietf:params:oauth:grant-type:token-exchange";
export const T3_TOKEN_TYPE_BOOTSTRAP =
  "urn:t3:params:oauth:token-type:environment-bootstrap";
export const T3_TOKEN_TYPE_ACCESS =
  "urn:ietf:params:oauth:token-type:access_token";
export const T3_APPROVER_SCOPES = "orchestration:read orchestration:operate";

/**
 * Normalize a user-supplied T3 Connect / server URL into HTTP base and WS URL.
 * Accepts: `https://abc.connect.t3.codes`, `abc.connect.t3.codes`, `wss://...`, `http://localhost:3773`.
 * @param {string} rawUrl
 * @returns {{ httpBase: string, wsUrl: string }}
 */
export function normalizeT3Endpoints(rawUrl) {
  let trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("请填写 T3 Connect 地址");
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  const scheme = trimmed.slice(0, trimmed.indexOf("://")).toLowerCase();
  if (!["http", "https", "ws", "wss"].includes(scheme)) {
    throw new Error(`仅支持 http(s)/ws(s) 协议，拒绝 ${scheme}`);
  }
  // Reject query/fragment/user-info on the raw string. `https://host?`,
  // `https://host#` and `https://@host` all parse with empty components and
  // would otherwise slip through a parsed-URL check.
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("T3 地址不得包含查询参数或片段");
  }
  const authorityStart = trimmed.indexOf("://") + 3;
  const authorityEndRaw = trimmed.slice(authorityStart).search(/[/?#]/);
  const authorityEnd = authorityEndRaw < 0 ? trimmed.length : authorityStart + authorityEndRaw;
  if (trimmed.slice(authorityStart, authorityEnd).includes("@")) {
    throw new Error("T3 地址不得包含用户名/密码凭据");
  }
  // Strip trailing slashes and any existing /ws path
  const withoutTrailing = trimmed.replace(/\/+$/, "");
  const httpBase = withoutTrailing
    .replace(/^wss:\/\//i, "https://")
    .replace(/^ws:\/\//i, "http://")
    .replace(/\/ws$/i, "");

  const wsBase = httpBase
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");

  const wsUrl = `${wsBase}/ws?orchestrationProtocol=${T3_ORCHESTRATION_PROTOCOL_VERSION}`;
  return { httpBase, wsUrl };
}

/**
 * Exchange a one-time T3 pairing code for a scoped Bearer access token.
 * @param {string} serverUrl
 * @param {string} pairingCode
 * @param {typeof fetch} [fetchFn]
 */
export async function exchangePairingCode(serverUrl, pairingCode, fetchFn = globalThis.fetch) {
  if (typeof fetchFn !== "function") {
    throw new Error("当前运行环境不支持 fetch，请改用 scripts/pair-t3.mjs 获取 Bearer Token");
  }
  const { httpBase } = normalizeT3Endpoints(serverUrl);
  const code = String(pairingCode || "").trim();
  if (!code) {
    throw new Error("请填写配对码");
  }

  const body = new URLSearchParams({
    grant_type: T3_GRANT_TYPE_TOKEN_EXCHANGE,
    subject_token: code,
    subject_token_type: T3_TOKEN_TYPE_BOOTSTRAP,
    requested_token_type: T3_TOKEN_TYPE_ACCESS,
    scope: T3_APPROVER_SCOPES,
    client_label: "Mi Band 10 Pro (AstroBox)",
    client_device_type: "mobile",
    client_os: "android",
  }).toString();

  const res = await fetchFn(`${httpBase}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
  });

  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-json error body
  }

  if (!res.ok) {
    const msg =
      parsed?.message ||
      parsed?.error_description ||
      parsed?.reason ||
      `HTTP ${res.status}`;
    throw new Error(`配对换取 Token 失败: ${msg}`);
  }

  if (!parsed?.access_token) {
    throw new Error("服务端未返回 access_token");
  }

  return {
    accessToken: parsed.access_token,
    tokenType: parsed.token_type || "Bearer",
    expiresIn: parsed.expires_in,
    scope: parsed.scope || T3_APPROVER_SCOPES,
  };
}

/**
 * Build an Effect RPC JSON Request frame.
 */
export function buildEffectRpcRequest(id, tag, payload) {
  return JSON.stringify({
    _tag: "Request",
    id: String(id),
    tag,
    payload: payload ?? {},
    headers: [],
  });
}

/**
 * Extract the richest approval detail for `requestId` from a thread projection object.
 */
function requestKey(threadId, requestId) {
  return `${threadId}\u0000${requestId}`;
}

export function extractApprovalDetail(projection, requestId) {
  if (!projection || typeof projection !== "object") return null;

  const candidateLists = [];
  if (Array.isArray(projection.runtimeRequests)) candidateLists.push(["runtimeRequests", projection.runtimeRequests]);
  if (Array.isArray(projection.visibleTurnItems)) candidateLists.push(["visibleTurnItems", projection.visibleTurnItems]);
  if (Array.isArray(projection.items)) candidateLists.push(["items", projection.items]);
  if (Array.isArray(projection.turnItems)) candidateLists.push(["turnItems", projection.turnItems]);
  if (Array.isArray(projection.turns)) {
    for (const turn of projection.turns) {
      if (Array.isArray(turn?.items)) candidateLists.push(["turns.items", turn.items]);
    }
  }

  // Every list is scanned: the same (threadId, requestId) can appear in more
  // than one place, and `userOnly` must be the strict OR of all copies. An
  // early return on the first hit could miss a `userOnly: true` in
  // `runtimeRequests` and wrongly let the band approve it.
  let found = null;
  for (const [name, list] of candidateLists) {
    for (const entry of list) {
      const item = entry?.item ?? entry;
      if (!item || item.requestId !== requestId) continue;
      if (name !== "runtimeRequests" && item.type !== "approval_request") continue;
      const userOnly = item.userOnly === true;
      if (!found) {
        found = {
          requestId: item.requestId,
          requestKind: item.requestKind || "permission",
          prompt: item.prompt || "",
          reason: item.reason || "",
          userOnly,
          pushHooks: item.pushHooks,
          options: item.options,
        };
      } else {
        // Merge instead of early-returning: a sparse `runtimeRequests` copy
        // must not shadow the richer prompt/reason from the turn items.
        if (userOnly) found.userOnly = true;
        if (!found.prompt && item.prompt) found.prompt = item.prompt;
        if (!found.reason && item.reason) found.reason = item.reason;
      }
    }
  }

  return found;
}

/**
 * Stateful T3 Code RPC protocol engine decoupled from any specific WebSocket transport.
 */
export class T3ApprovalClient {
  /**
   * @param {{
   *   sendFrame: (jsonText: string) => void,
   *   onApprovalsChanged?: (items: object[]) => void,
   *   onDecisionResult?: (result: { requestId: string, ok: boolean, decision: string, message?: string }) => void,
   *   onProtocolFailure?: (message: string) => void,
   *   onLog?: (msg: string) => void,
   * }} hooks
   */
  constructor(hooks) {
    this.hooks = hooks;
    this.nextRpcId = 1;
    this.shellSubId = null;
    this.pendingRpcMeta = new Map(); // rpcId -> { kind, threadId?, requestId?, decision? }
    this.threads = new Map(); // threadId -> { threadId, title, pendingRuntimeRequest }
    // All detail / in-flight caches use a (threadId, requestId) composite key so
    // two threads that happen to reuse the same requestId never collide.
    this.details = new Map(); // `${threadId}\0${requestId}` -> detail
    this.inFlightProjectionThreads = new Map(); // `${threadId}\0${requestId}` -> requestId
    this.pendingCreatedAtFallback = new Map(); // composite key -> stable ms
  }

  reset() {
    this.shellSubId = null;
    this.pendingRpcMeta.clear();
    this.threads.clear();
    this.details.clear();
    this.inFlightProjectionThreads.clear();
    this.pendingCreatedAtFallback.clear();
  }

  /**
   * Start subscribing to the T3 OrchestrationV2 shell stream right after WS opens.
   */
  start() {
    this.reset();
    const id = String(this.nextRpcId++);
    this.shellSubId = id;
    this.pendingRpcMeta.set(id, { kind: "subscribeShell" });
    this.hooks.sendFrame(buildEffectRpcRequest(id, "orchestration.subscribeShell", {}));
  }

  /**
   * Dispatch `runtime-request.respond` to approve or decline a pending request.
   */
  respond({ threadId, requestId, decision, opId, feedback }) {
    const id = String(this.nextRpcId++);
    const commandId = `band-${Date.now()}-${id}`;
    this.pendingRpcMeta.set(id, {
      kind: "dispatchCommand",
      threadId,
      requestId,
      decision,
      opId,
    });

    const payload = {
      type: "runtime-request.respond",
      commandId,
      threadId,
      requestId,
      decision,
    };
    if (feedback) {
      payload.feedback = feedback;
    }

    this.hooks.sendFrame(
      buildEffectRpcRequest(id, "orchestration.dispatchCommand", payload),
    );
    return commandId;
  }

  /**
   * Ask the server to prove liveness. The reply arrives as a `Pong` frame and
   * refreshes `onServerActivity`, which is the only thing allowed to advance
   * the band's `syncedAt` freshness.
   */
  ping() {
    this.hooks.sendFrame(JSON.stringify({ _tag: "Ping" }));
  }

  /**
   * Feed a raw incoming WebSocket text frame into the RPC state machine.
   */
  handleTextFrame(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }

    const frames = Array.isArray(parsed) ? parsed : [parsed];
    for (const frame of frames) {
      this._handleFrame(frame);
    }
  }

  _handleFrame(frame) {
    if (!frame || typeof frame !== "object") return;
    const tag = frame._tag;
    const reqId = frame.requestId != null ? String(frame.requestId) : null;

    if (tag === "Ping") {
      this.hooks.sendFrame(JSON.stringify({ _tag: "Pong" }));
      this.hooks.onServerActivity?.();
      this._emitApprovals();
      return;
    }

    if (tag === "Pong") {
      this.hooks.onServerActivity?.();
      this._emitApprovals();
      return;
    }

    if (tag === "Defect") {
      this.hooks.onProtocolFailure?.(frame.defect?.message || "T3 RPC 协议错误");
      return;
    }

    if (tag === "Chunk" && reqId === this.shellSubId) {
      // Effect waits for an Ack before sending the next chunk on this stream.
      this.hooks.sendFrame(JSON.stringify({ _tag: "Ack", requestId: reqId }));
      if (this.shellSubId !== reqId) return;
      const values = Array.isArray(frame.values) ? frame.values : [];
      let changed = false;
      for (const item of values) {
        if (this._applyShellStreamItem(item)) {
          changed = true;
        }
      }
      if (changed) {
        this._emitApprovals();
      }
      return;
    }

    if (tag === "Exit" && reqId && this.pendingRpcMeta.has(reqId)) {
      const meta = this.pendingRpcMeta.get(reqId);
      this.pendingRpcMeta.delete(reqId);

      const exit = frame.exit;
      const isSuccess = exit && exit._tag === "Success";

      if (meta.kind === "subscribeShell") {
        this.shellSubId = null;
        this.hooks.onProtocolFailure?.(this._extractExitError(exit) || "T3 待批阅订阅已结束");
        return;
      }

      if (meta.kind === "getThreadProjection") {
        const projectionKey = requestKey(meta.threadId, meta.requestId);
        if (this.inFlightProjectionThreads.get(projectionKey) === meta.requestId) {
          this.inFlightProjectionThreads.delete(projectionKey);
        }
        if (this.threads.get(meta.threadId)?.pendingRuntimeRequest?.id !== meta.requestId) return;
        if (isSuccess && exit.value) {
          const detail = extractApprovalDetail(exit.value, meta.requestId);
          if (detail) {
            this.details.set(projectionKey, detail);
            this.hooks.onServerActivity?.();
            this._emitApprovals();
          }
        } else {
          this.hooks.onLog?.(this._extractExitError(exit) || "读取 T3 审批详情失败");
        }
        return;
      }

      if (meta.kind === "dispatchCommand") {
        if (isSuccess) {
          this.details.delete(requestKey(meta.threadId, meta.requestId));
          const thread = this.threads.get(meta.threadId);
          if (thread && thread.pendingRuntimeRequest?.id === meta.requestId) {
            thread.pendingRuntimeRequest = null;
          }
          this.hooks.onDecisionResult?.({
            requestId: meta.requestId,
            threadId: meta.threadId,
            opId: meta.opId,
            ok: true,
            decision: meta.decision,
            message: "已提交",
          });
          this._emitApprovals();
        } else {
          const errMsg = this._extractExitError(exit) || "T3 拒绝了审批请求";
          this.hooks.onDecisionResult?.({
            requestId: meta.requestId,
            threadId: meta.threadId,
            opId: meta.opId,
            ok: false,
            decision: meta.decision,
            message: errMsg,
          });
        }
      }
    }
  }

  _extractExitError(exit) {
    const causes = Array.isArray(exit?.cause) ? exit.cause : [exit?.cause];
    for (const cause of causes) {
      const msg = cause?.error?.message || cause?.failure?.message || cause?.defect?.message || cause?.message;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
  }

  _applyShellStreamItem(item) {
    if (!item || typeof item !== "object") return false;

    if (item.kind === "snapshot" && item.snapshot) {
      const threads = Array.isArray(item.snapshot.threads) ? item.snapshot.threads : [];
      // Repository identity refreshes reuse `snapshot` with an empty thread list.
      // A roots payload that still carries threads is a real snapshot and must not be dropped.
      if (Array.isArray(item.resolvedRepositoryIdentityRoots) && threads.length === 0) return false;
      const snapshotIds = new Set(threads.map((thread) => thread.id));
      for (const threadId of this.threads.keys()) {
        if (!snapshotIds.has(threadId)) this._removeThread(threadId);
      }
      for (const thread of threads) {
        this._upsertThread(thread);
      }
      this.hooks.onSnapshotSeen?.();
      return true;
    }

    if (item.kind === "thread.updated" && item.thread) {
      this._upsertThread(item.thread);
      this.hooks.onServerActivity?.();
      return true;
    }

    if (item.kind === "thread.removed" && item.threadId) {
      return this._removeThread(item.threadId);
    }

    return false;
  }

  _removeThread(threadId) {
    const pendingId = this.threads.get(threadId)?.pendingRuntimeRequest?.id;
    if (pendingId) {
      const key = requestKey(threadId, pendingId);
      this.details.delete(key);
      this.inFlightProjectionThreads.delete(key);
      this.pendingCreatedAtFallback.delete(key);
    }
    return this.threads.delete(threadId);
  }

  _upsertThread(thread) {
    if (!thread?.id) return;
    const prev = this.threads.get(thread.id);
    let pending = thread.pendingRuntimeRequest || null;

    // A missing/invalid createdAt must resolve to one stable timestamp,
    // otherwise the derived revision would drift on every re-read.
    if (pending && pending.id) {
      const key = requestKey(thread.id, pending.id);
      const parsed = pending.createdAt ? Date.parse(pending.createdAt) : NaN;
      if (Number.isFinite(parsed)) {
        pending = { ...pending, createdAtMs: parsed };
        // Persist the first valid createdAt so later updates that omit it keep
        // the original timestamp instead of drifting the revision.
        this.pendingCreatedAtFallback.set(key, parsed);
      } else {
        let fallback = this.pendingCreatedAtFallback.get(key);
        if (!Number.isFinite(fallback)) {
          fallback = Date.now();
          this.pendingCreatedAtFallback.set(key, fallback);
        }
        pending = { ...pending, createdAtMs: fallback };
      }
    }

    if (prev?.pendingRuntimeRequest?.id && prev.pendingRuntimeRequest.id !== pending?.id) {
      const oldKey = requestKey(thread.id, prev.pendingRuntimeRequest.id);
      this.details.delete(oldKey);
      this.pendingCreatedAtFallback.delete(oldKey);
    }

    this.threads.set(thread.id, {
      threadId: thread.id,
      title: thread.title || "未命名线程",
      pendingRuntimeRequest: pending,
    });

    if (
      pending &&
      pending.id &&
      !this.details.has(requestKey(thread.id, pending.id)) &&
      this.inFlightProjectionThreads.get(requestKey(thread.id, pending.id)) !== pending.id
    ) {
      this._fetchThreadProjection(thread.id, pending.id);
    }
  }

  _fetchThreadProjection(threadId, requestId) {
    this.inFlightProjectionThreads.set(requestKey(threadId, requestId), requestId);
    const id = String(this.nextRpcId++);
    this.pendingRpcMeta.set(id, {
      kind: "getThreadProjection",
      threadId,
      requestId,
    });
    this.hooks.sendFrame(
      buildEffectRpcRequest(id, "orchestration.getThreadProjection", { threadId }),
    );
  }

  /**
   * Current sorted list of pending approval requests across all threads.
   */
  getPendingApprovals() {
    const result = [];
    for (const thread of this.threads.values()) {
      const pending = thread.pendingRuntimeRequest;
      if (!pending || !pending.id) continue;
      const detail = this.details.get(requestKey(thread.threadId, pending.id));
      const createdAtMs = Number.isFinite(pending.createdAtMs)
        ? pending.createdAtMs
        : pending.createdAt
          ? Date.parse(pending.createdAt)
          : 0;
      result.push({
        requestId: pending.id,
        threadId: thread.threadId,
        threadTitle: thread.title,
        requestKind: detail?.requestKind || pending.kind || "permission",
        prompt:
          detail?.prompt ||
          (pending.kind === "user_input"
            ? "Agent 正在等待输入，请查看手机 T3"
            : `等待批阅 (${pending.kind || "permission"})`),
        reason: detail?.reason || "",
        pushHooks: detail?.pushHooks,
        options: detail?.options,
        detailReady: Boolean(detail),
        userOnly: Boolean(pending.userOnly || detail?.userOnly || pending.kind === "user_input"),
        createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
      });
    }
    result.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return result;
  }

  _emitApprovals() {
    this.hooks.onApprovalsChanged?.(this.getPendingApprovals());
  }
}
