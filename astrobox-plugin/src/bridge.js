import {
  WATCH_APP_PACKAGE,
  MAX_STATE_BYTES,
  DEFAULT_PAGE_SIZE,
  buildStatePacket,
  buildAckPacket,
  parseWatchMessage,
  compactKey,
  computeItemRevision,
  watchActsFor,
  truncateText,
} from "../../shared/protocol.mjs";
import { assessApprovalRisk } from "../../shared/safety.mjs";
import { T3ApprovalClient, normalizeT3Endpoints } from "./t3-rpc.js";

const FOCUS_NOTIFY_ID = 90301;
const WS_EVENT_NAME = "t3_ws";
const RECONNECT_TIMER_PAYLOAD = "t3_reconnect";
const SERVER_FRESHNESS_PROBE_MS = 10000;

/**
 * Coordinates:
 *   T3 Code WebSocket RPC <-> Fail-Closed Risk Policy <-> Protocol V2 <-> AstroBox.
 *
 * Host dependencies are injected so this exact bridge runs inside both:
 *   1. Android AstroBox API Level 4 WASI plugin
 *   2. Local Node.js simulator & automated test suite
 */
export class T3BandBridge {
  /**
   * @param {{
   *   wsConnect: (opts: object) => { id: number },
   *   wsSendText: (id: number, text: string) => void,
   *   wsClose: (id: number) => void,
   *   sendToWatch: (deviceAddr: string, pkgName: string, data: string) => void,
   *   registerWatchRecv: (deviceAddr: string, pkgName: string) => void,
   *   sendNotification: (deviceAddr: string, message: object) => void,
   *   removeNotification: (deviceAddr: string, id: number) => void,
   *   setTimeout: (delayMs: number, payload: string) => number,
   *   clearTimer: (timerId: number) => void,
   *   onStateChange?: () => void,
   *   onLog?: (line: string) => void,
   * }} host
   */
  constructor(host) {
    this.host = host;
    this.config = {
      serverUrl: "",
      accessToken: "",
      envLabel: "T3 Connect",
      deviceAddr: "",
      watchPkg: WATCH_APP_PACKAGE,
      enableFocusNotification: true,
    };

    this.wsId = null;
    this.wsConnected = false;
    this.firstSnapshotSeen = false;
    this.syncedAt = 0;
    this.seq = 0;
    this.watchPage = 1;
    this.lastError = "";
    this.reconnectTimerId = null;
    this.reconnectAttempt = 0;
    this.manualDisconnect = false;
    this.registeredWatchAddr = "";
    this.notifySequence = 1;
    this.lastNotifiedIds = "";
    this.logs = [];
    this.pendingDecisions = new Map();
    this.pendingAliases = new Map();

    this.t3 = new T3ApprovalClient({
      sendFrame: (jsonText) => this._sendWsFrame(jsonText),
      onApprovalsChanged: () => this._handleApprovalsUpdated(),
      onDecisionResult: (res) => this._handleDecisionResult(res),
      onProtocolFailure: (message) => this._handleConnectionFailure(message),
      onSnapshotSeen: () => {
        this.firstSnapshotSeen = true;
        this.syncedAt = Date.now();
      },
      // Any server-originated activity (snapshot, thread.updated, Pong, a
      // successful refresh) proves the link is live; keep syncedAt moving so a
      // long-lived session never looks stale to the band.
      onServerActivity: () => {
        this.syncedAt = Date.now();
      },
      onLog: (m) => this._log(m),
    });
  }

  _log(message) {
    const line = `[${new Date().toTimeString().slice(0, 8)}] ${message}`;
    this.logs.unshift(line);
    if (this.logs.length > 30) this.logs.length = 30;
    this.host.onLog?.(line);
    this.host.onStateChange?.();
  }

  updateConfig(partial) {
    Object.assign(this.config, partial);
    if (this.config.deviceAddr && this.config.deviceAddr !== this.registeredWatchAddr) {
      this._ensureWatchListener();
    }
    if (partial.enableFocusNotification === false && this.lastNotifiedIds) {
      this._clearNotification();
    } else if (partial.enableFocusNotification === true) {
      this._syncNotification(this.getEnrichedApprovals());
    }
    this.host.onStateChange?.();
  }

  _ensureWatchListener() {
    if (!this.config.deviceAddr || this.config.deviceAddr === this.registeredWatchAddr) return;
    try {
      this.host.registerWatchRecv(this.config.deviceAddr, this.config.watchPkg);
      this.registeredWatchAddr = this.config.deviceAddr;
      this._log(`已注册手环互联监听: ${this.config.deviceAddr}`);
    } catch (err) {
      this._log(`注册手环监听失败: ${err?.message || err}`);
    }
  }

  _resetSyncState() {
    this.firstSnapshotSeen = false;
    this.syncedAt = 0;
    this.seq = 0;
    this.watchPage = 1;
    this.pendingDecisions.clear();
    this.pendingAliases.clear();
  }

  connect() {
    this.manualDisconnect = false;
    this._clearReconnectTimer();

    if (!this.config.serverUrl.trim()) {
      this.lastError = "请先填写 T3 Connect 地址";
      this._log(this.lastError);
      return false;
    }
    if (!this.config.accessToken.trim()) {
      this.lastError = "请先通过配对码换取或填写 Bearer Token";
      this._log(this.lastError);
      return false;
    }

    if (this.wsId !== null) {
      this._closeSocketSilently();
    }

    this._ensureWatchListener();
    this._resetSyncState();

    try {
      const { wsUrl } = normalizeT3Endpoints(this.config.serverUrl);
      const info = this.host.wsConnect({
        url: wsUrl,
        headers: [
          { name: "Authorization", value: `Bearer ${this.config.accessToken.trim()}` },
        ],
        protocols: [],
        eventName: WS_EVENT_NAME,
        timeoutMs: 15000,
        pingIntervalMs: 15000,
      });

      this.wsId = info.id;
      this.wsConnected = true;
      this.lastError = "";
      this.reconnectAttempt = 0;
      this._log(`已连接 T3 服务端 (${wsUrl})`);

      this.t3.start();
      if (!this.wsConnected) return false;
      this.pushStateToWatch();
      return true;
    } catch (err) {
      this._handleConnectionFailure(String(err?.message || err || "连接失败"));
      return false;
    }
  }

  disconnect() {
    this.manualDisconnect = true;
    this._clearReconnectTimer();
    this._closeSocketSilently();
    this.t3.reset();
    this.wsConnected = false;
    this.lastError = "";
    this._resetSyncState();
    this._clearNotification();
    this._log("已手动断开 T3 连接");
    this.pushStateToWatch();
  }

  _closeSocketSilently() {
    if (this.wsId !== null) {
      const id = this.wsId;
      this.wsId = null;
      try {
        this.host.wsClose(id);
      } catch {
        // ignore close errors
      }
    }
  }

  _sendWsFrame(jsonText) {
    if (this.wsId === null || !this.wsConnected) return;
    try {
      this.host.wsSendText(this.wsId, jsonText);
    } catch (err) {
      this._handleConnectionFailure(`WS 发送失败: ${err?.message || err}`);
    }
  }

  _handleConnectionFailure(message) {
    this._closeSocketSilently();
    this.t3.reset();
    this.wsConnected = false;
    this.lastError = message;
    this._resetSyncState();
    if (this.lastNotifiedIds) this._clearNotification();
    this._log(`T3 连接失败: ${message}`);
    this.pushStateToWatch();
    if (!this.manualDisconnect) this._scheduleReconnect();
  }

  /**
   * Handle `plugin-message` event emitted by AstroBox WebSocket host.
   * @param {string} rawPayload
   */
  handleWsPluginEvent(rawPayload) {
    let outer;
    try {
      outer = JSON.parse(rawPayload);
    } catch {
      return;
    }

    let msg = outer;
    if (outer?.eventName !== undefined) {
      if (outer.host !== true || outer.eventName !== WS_EVENT_NAME || typeof outer.payload !== "string") return;
      try {
        msg = JSON.parse(outer.payload);
      } catch {
        return;
      }
    }

    if (this.wsId === null || msg?.id !== this.wsId) return;

    if (msg?.type === "text" && typeof msg.data === "string") {
      this.t3.handleTextFrame(msg.data);
      return;
    }

    if (msg?.type === "closed") {
      this.wsId = null;
      this._handleConnectionFailure(msg.error || msg.reason || `连接关闭 (${msg.code || 1006})`);
    }
  }

  /**
   * Handle `interconnect-message` emitted from Xiaomi Smart Band 10 Pro QuickApp.
   * @param {string|object} rawPayload
   */
  handleWatchMessage(rawPayload) {
    let dataField = rawPayload;
    if (typeof rawPayload === "string") {
      try {
        const wrapper = JSON.parse(rawPayload);
        if (wrapper && typeof wrapper === "object" && "payloadText" in wrapper) {
          if (wrapper.addr !== this.config.deviceAddr || wrapper.pkgName !== this.config.watchPkg) return;
          dataField = wrapper.payloadText;
        } else if (
          wrapper &&
          typeof wrapper === "object" &&
          "data" in wrapper &&
          !("v" in wrapper) &&
          !("t" in wrapper)
        ) {
          if (wrapper.addr && wrapper.addr !== this.config.deviceAddr) return;
          dataField = wrapper.data;
        }
      } catch {
        // rawPayload itself might already be JSON text handled below
      }
    }

    const parsed = parseWatchMessage(dataField);
    if (!parsed.ok) {
      if (parsed.error !== "invalid_json") this._log(`忽略手环消息: ${parsed.error}`);
      return;
    }

    if (parsed.type === "sync") {
      this.watchPage = 1;
      if (!this.wsConnected && !this.manualDisconnect && this.config.serverUrl && this.config.accessToken) {
        this.connect();
      } else {
        // A band-driven sync must not fabricate freshness: only real upstream
        // frames advance syncedAt. If the last confirmed server activity is
        // old, probe the server so the next state packet carries a real time.
        if (
          this.wsConnected &&
          this.firstSnapshotSeen &&
          Date.now() - this.syncedAt > SERVER_FRESHNESS_PROBE_MS
        ) {
          this.t3.ping();
        }
        this.pushStateToWatch(undefined, 1);
      }
      return;
    }

    if (parsed.type === "page") {
      this.watchPage = parsed.page;
      this.pushStateToWatch(undefined, parsed.page);
      return;
    }

    if (parsed.type === "ping") {
      // The band answers `ping` with `pong`; a phone-side probe just refreshes state.
      this.pushStateToWatch();
      return;
    }

    if (parsed.type === "decide") {
      this._handleWatchDecision(parsed);
    }
  }

  handleTimerEvent(payload) {
    if (payload === RECONNECT_TIMER_PAYLOAD && !this.manualDisconnect && !this.wsConnected) {
      this.reconnectTimerId = null;
      this._log("尝试自动重连 T3...");
      this.connect();
    }
  }

  /**
   * Return current pending items enriched with the fail-closed risk policy.
   */
  getEnrichedApprovals() {
    return this.t3.getPendingApprovals().map((item) => ({
      ...item,
      ...assessApprovalRisk(item),
    }));
  }

  _findTarget(compactId, compactTid) {
    return this.getEnrichedApprovals().find(
      (it) => compactKey(it.requestId) === compactId && compactKey(it.threadId) === compactTid,
    );
  }

  _handleWatchDecision({ requestId, threadId, rev, decision, opId }) {
    if (!this.wsConnected || !this.firstSnapshotSeen) {
      this._sendAckToWatch({
        id: requestId,
        rev,
        opId,
        status: "failed",
        msg: "T3 未连接",
      });
      return;
    }

    const target = this._findTarget(requestId, threadId);
    if (!target) {
      this._sendAckToWatch({
        id: requestId,
        rev,
        opId,
        status: "expired",
        msg: "该请求已不存在",
      });
      this.pushStateToWatch();
      return;
    }

    const expectedRev = computeItemRevision(target);
    if (rev !== expectedRev) {
      this._log(`拒绝过期手环决策: rev 不匹配 (${requestId})`);
      this._sendAckToWatch({
        id: requestId,
        rev: expectedRev,
        opId,
        status: "expired",
        msg: "请求已变更，请刷新后重试",
      });
      this.pushStateToWatch();
      return;
    }

    const acts = watchActsFor(target);
    if (!acts.includes(decision)) {
      this._log(`已拒绝手环端非法决策 [${decision}] (${target.requestId})`);
      this._sendAckToWatch({
        id: requestId,
        rev,
        opId,
        status: "rejected",
        msg: target.userOnly ? "请在手机 T3 处理此请求" : "该请求仅支持手机批准",
      });
      return;
    }

    this._log(`收到手环批阅 [${decision}] -> ${truncateText(target.prompt, 36)}`);
    // Duplicate while the original is still in flight: never drop it
    // silently. A retransmitted opId is already wired to its callback; a new
    // opId is aliased so the completion ack resolves its UI too.
    if (this.pendingDecisions.has(opId)) {
      this._log(`\u5ba1\u6279\u63d0\u4ea4\u4ecd\u5728\u9014\uff0c\u5ffd\u7565\u91cd\u590d opId: ${opId}`);
      return;
    }
    const requestKey = `${target.threadId}\u0000${target.requestId}`;
    const existingOpId = [...this.pendingDecisions.entries()]
      .find(([, p]) => `${p.threadId}\u0000${p.requestId}` === requestKey)?.[0];
    if (existingOpId && existingOpId !== opId) {
      this.pendingAliases.set(opId, existingOpId);
      this._log(`\u5ba1\u6279\u5df2\u5728\u9014\uff0c\u91cd\u590d\u63d0\u4ea4\u5df2\u5173\u8054\u539f\u8bf7\u6c42: ${opId}`);
      return;
    }
    this.pendingDecisions.set(opId, {
      requestId: target.requestId,
      threadId: target.threadId,
      rev,
      decision,
      compactId: requestId,
    });
    this.t3.respond({
      threadId: target.threadId,
      requestId: target.requestId,
      decision,
      opId,
    });
  }

  _handleApprovalsUpdated() {
    const items = this.getEnrichedApprovals();
    this.pushStateToWatch(items);
    this._syncNotification(items);
    this.host.onStateChange?.();
  }

  _handleDecisionResult(result) {
    const pending = result.opId ? this.pendingDecisions.get(result.opId) : null;
    if (pending) this.pendingDecisions.delete(result.opId);
    const aliases = [];
    if (result.opId) {
      for (const [alias, canonical] of this.pendingAliases) {
        if (canonical === result.opId) aliases.push(alias);
      }
      for (const alias of aliases) this.pendingAliases.delete(alias);
    }

    const compactId = pending ? pending.compactId : compactKey(result.requestId);
    const rev = pending ? pending.rev : "";
    let status;
    if (result.ok) {
      status = "applied";
    } else if (/no pending|already|not found|resolved|不存在|已处理|已失效/i.test(result.message || "")) {
      status = "already_resolved";
    } else {
      status = "failed";
    }

    this._log(
      result.ok
        ? `审批已生效 (${result.decision}): ${result.requestId}`
        : `审批提交失败: ${result.message}`,
    );
    this._sendAckToWatch({
      id: compactId,
      rev,
      opId: result.opId || "",
      status,
      msg: result.message || "",
    });
    for (const alias of aliases) {
      this._sendAckToWatch({
        id: compactId,
        rev,
        opId: alias,
        status,
        msg: result.message || "",
      });
    }
    this._handleApprovalsUpdated();
  }

  pushStateToWatch(precomputedItems, page) {
    if (!this.config.deviceAddr) return;
    const items = precomputedItems ?? this.getEnrichedApprovals();
    const targetPage = typeof page === "number" ? page : this.watchPage;
    this.watchPage = targetPage;
    // syncedAt is advanced only by onSnapshotSeen/onServerActivity (real T3
    // upstream frames); a local push must not mask an upstream that went quiet.
    const packet = buildStatePacket({
      online: this.wsConnected && this.firstSnapshotSeen,
      syncedAt: this.syncedAt,
      seq: this.seq++,
      items,
      page: targetPage,
      pageSize: DEFAULT_PAGE_SIZE,
      maxBytes: MAX_STATE_BYTES,
      env: this.config.envLabel,
      err: this.lastError,
    });
    try {
      this.host.sendToWatch(this.config.deviceAddr, this.config.watchPkg, JSON.stringify(packet));
    } catch (err) {
      this._log(`推送手环状态失败: ${err?.message || err}`);
    }
  }

  _sendAckToWatch({ id, rev, opId, status, msg }) {
    if (!this.config.deviceAddr) return;
    try {
      const packet = buildAckPacket({ id, rev, opId, status, msg });
      this.host.sendToWatch(this.config.deviceAddr, this.config.watchPkg, JSON.stringify(packet));
    } catch (err) {
      this._log(`推送手环回执失败: ${err?.message || err}`);
    }
  }

  _syncNotification(items) {
    if (!this.config.deviceAddr || !this.config.enableFocusNotification) return;

    if (!items || items.length === 0) {
      if (this.lastNotifiedIds !== "") {
        this._clearNotification();
      }
      return;
    }

    const signature = items.map((i) => `${i.requestId}:${i.prompt}`).join("|");
    if (signature === this.lastNotifiedIds) return;

    const top = items[0];
    const countLabel = items.length > 1 ? `(${items.length}项待批)` : "(待批阅)";
    const title = top.blocked ? `⚠️ T3 高危请求 ${countLabel}` : `T3 待批阅 ${countLabel}`;
    const body = truncateText(`${top.threadTitle}: ${top.prompt}`, 72);

    try {
      this.host.sendNotification(this.config.deviceAddr, {
        id: FOCUS_NOTIFY_ID,
        appName: "T3 批阅",
        title,
        subTitle: top.riskNote || "打开手环「T3 批阅」处理",
        body,
        liveActivity: {
          tag: "focus",
          val: {
            style: 1,
            title: { chars: title },
            content: { chars: body },
            desc: { chars: "点开手环「T3 批阅」批准或拒绝" },
            updatable: true,
            sequence: this.notifySequence++,
          },
        },
      });
      this.lastNotifiedIds = signature;
    } catch (err) {
      this._log(`发送手环焦点通知失败: ${err?.message || err}`);
    }
  }

  _clearNotification() {
    this.lastNotifiedIds = "";
    if (!this.config.deviceAddr) return;
    try {
      this.host.removeNotification(this.config.deviceAddr, FOCUS_NOTIFY_ID);
    } catch {
      // ignore if already dismissed
    }
  }

  _scheduleReconnect() {
    this._clearReconnectTimer();
    const delayMs = Math.min(30000, 3000 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    try {
      this.reconnectTimerId = this.host.setTimeout(delayMs, RECONNECT_TIMER_PAYLOAD);
    } catch {
      // ignore if timer unavailable
    }
  }

  _clearReconnectTimer() {
    if (this.reconnectTimerId !== null) {
      try {
        this.host.clearTimer(this.reconnectTimerId);
      } catch {
        // ignore
      }
      this.reconnectTimerId = null;
    }
  }
}
