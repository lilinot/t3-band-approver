import {
  WATCH_APP_PACKAGE,
  encodeDecisionAck,
  encodeStateSync,
  parseWatchMessage,
  truncateText,
} from "../../shared/protocol.mjs";
import { assessApprovalRisk } from "../../shared/safety.mjs";
import { T3ApprovalClient, normalizeT3Endpoints } from "./t3-rpc.js";

const FOCUS_NOTIFY_ID = 90301;
const WS_EVENT_NAME = "t3_ws";
const RECONNECT_TIMER_PAYLOAD = "t3_reconnect";

/**
 * Coordinates:
 *   T3 Code WebSocket RPC <-> Risk Policy <-> AstroBox Interconnect & Focus Notification.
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
      blockHighRiskOnWatch: true,
    };

    this.wsId = null;
    this.wsConnected = false;
    this.lastError = "";
    this.reconnectTimerId = null;
    this.reconnectAttempt = 0;
    this.manualDisconnect = false;
    this.registeredWatchAddr = "";
    this.notifySequence = 1;
    this.lastNotifiedIds = "";
    this.logs = [];

    this.t3 = new T3ApprovalClient({
      sendFrame: (jsonText) => this._sendWsFrame(jsonText),
      onApprovalsChanged: () => this._handleApprovalsUpdated(),
      onDecisionResult: (res) => this._handleDecisionResult(res),
      onProtocolFailure: (message) => this._handleConnectionFailure(message),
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
   * @param {string} rawPayload
   */
  handleWatchMessage(rawPayload) {
    let dataField = rawPayload;
    if (typeof rawPayload === "string") {
      try {
        const wrapper = JSON.parse(rawPayload);
        if (wrapper && typeof wrapper === "object" && "payloadText" in wrapper) {
          if (wrapper.addr !== this.config.deviceAddr || wrapper.pkgName !== this.config.watchPkg) return;
          dataField = wrapper.payloadText;
        } else if (wrapper && typeof wrapper === "object" && "data" in wrapper && !("op" in wrapper)) {
          if (wrapper.addr && wrapper.addr !== this.config.deviceAddr) return;
          dataField = wrapper.data;
        }
      } catch {
        // rawPayload itself might already be JSON text handled below
      }
    }

    const msg = parseWatchMessage(dataField);
    if (!msg) return;

    if (msg.op === "sync" || msg.op === "ping") {
      if (!this.wsConnected && !this.manualDisconnect && this.config.serverUrl && this.config.accessToken) {
        this.connect();
      } else {
        this.pushStateToWatch();
      }
      return;
    }

    if (msg.op === "decide") {
      this._handleWatchDecision(msg);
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
   * Return current pending items enriched with risk classification.
   */
  getEnrichedApprovals() {
    const rawItems = this.t3.getPendingApprovals();
    return rawItems.map((item) => {
      if (!item.userOnly && !item.detailReady) {
        return { ...item, risk: "high", riskNote: "尚未取得审批详情，请在 T3 核对", blocked: true };
      }
      const safety = assessApprovalRisk(item, {
        blockHighRiskOnWatch: this.config.blockHighRiskOnWatch,
      });
      return {
        ...item,
        ...safety,
      };
    });
  }

  _handleWatchDecision({ requestId, threadId, decision }) {
    if (!this.wsConnected) {
      this._sendAckToWatch({
        requestId,
        ok: false,
        decision,
        message: "T3 未连接",
      });
      return;
    }

    const target = this.getEnrichedApprovals().find(
      (it) => it.requestId === requestId && it.threadId === threadId,
    );

    if (!target) {
      this._sendAckToWatch({
        requestId,
        ok: true,
        decision,
        message: "该请求已被其他端处理",
      });
      this.pushStateToWatch();
      return;
    }

    if (target.userOnly || (target.options?.length && !target.options.some((option) => option.decision === decision))) {
      this._sendAckToWatch({ requestId, ok: false, decision, message: "请在手机或电脑 T3 处理此请求" });
      return;
    }

    if (target.blocked && decision !== "decline" && decision !== "cancel") {
      this._log(`已拦截手环端高危批准: ${target.riskNote} (${target.requestId})`);
      this._sendAckToWatch({
        requestId,
        ok: false,
        decision,
        message: "高危操作请在手机 T3 确认",
      });
      return;
    }

    this._log(`收到手环批阅 [${decision}] -> ${truncateText(target.prompt, 36)}`);
    this.t3.respond({
      threadId,
      requestId,
      decision,
    });
  }

  _handleApprovalsUpdated() {
    const items = this.getEnrichedApprovals();
    this.pushStateToWatch(items);
    this._syncNotification(items);
    this.host.onStateChange?.();
  }

  _handleDecisionResult(result) {
    this._log(
      result.ok
        ? `审批已生效 (${result.decision}): ${result.requestId}`
        : `审批提交失败: ${result.message}`,
    );
    this._sendAckToWatch(result);
    this.host.onStateChange?.();
  }

  pushStateToWatch(precomputedItems) {
    if (!this.config.deviceAddr) return;
    const items = precomputedItems ?? this.getEnrichedApprovals();
    const payload = encodeStateSync({
      connected: this.wsConnected,
      envLabel: this.config.envLabel,
      error: this.lastError,
      items,
    });
    try {
      this.host.sendToWatch(this.config.deviceAddr, this.config.watchPkg, payload);
    } catch (err) {
      this._log(`推送手环状态失败: ${err?.message || err}`);
    }
  }

  _sendAckToWatch(ack) {
    if (!this.config.deviceAddr) return;
    try {
      this.host.sendToWatch(
        this.config.deviceAddr,
        this.config.watchPkg,
        encodeDecisionAck(ack),
      );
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
