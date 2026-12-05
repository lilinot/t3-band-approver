/**
 * AstroBox API Level 4 Plugin Entry (`psys-world-v4`)
 *
 * Runs on Android AstroBox (and desktop/iOS AstroBox).
 * Bridges T3 Code (via T3 Connect HTTPS/WSS tunnel) <-> Xiaomi Smart Band 10 Pro QuickApp (`com.t3band.approver`).
 *
 * Note on AstroBox ComponentizeJS bindings:
 *   - WIT enums are passed as strings ('div', 'button', 'input', 'switch', ...).
 *   - Host async funcs are synchronously lowered, so call them directly without needing await.
 */

import { getConnectedDeviceList } from "astrobox:psys-host-v4/device";
import { sendQaicMessage } from "astrobox:psys-host-v4/interconnect";
import { send as sendDeviceNotification, remove as removeDeviceNotification } from "astrobox:psys-host-v4/notification";
import { registerInterconnectRecv } from "astrobox:psys-host-v4/register";
import { setTimeout as hostSetTimeout, clearTimer as hostClearTimer } from "astrobox:psys-host-v4/timer";
import { Element, render, renderToTextCard } from "astrobox:psys-host-v4/ui";
import { connect as wsConnect, send as wsSend, close as wsClose } from "astrobox:psys-host-v4/websocket";

import { T3BandBridge } from "./bridge.js";
import { exchangePairingCode } from "./t3-rpc.js";

let activeElementId = "";
let pairingCodeDraft = "";
let devicesCache = [];

const bridge = new T3BandBridge({
  wsConnect(opts) {
    return wsConnect(opts);
  },
  wsSendText(id, text) {
    wsSend(id, { tag: "text", val: text });
  },
  wsClose(id) {
    wsClose(id, 1000, "client-close");
  },
  sendToWatch(deviceAddr, pkgName, data) {
    sendQaicMessage(deviceAddr, pkgName, data);
  },
  registerWatchRecv(deviceAddr, pkgName) {
    registerInterconnectRecv(deviceAddr, pkgName);
  },
  sendNotification(deviceAddr, message) {
    sendDeviceNotification(deviceAddr, message);
  },
  removeNotification(deviceAddr, id) {
    removeDeviceNotification(deviceAddr, id);
  },
  setTimeout(delayMs, payload) {
    return hostSetTimeout(delayMs, payload);
  },
  clearTimer(timerId) {
    hostClearTimer(timerId);
  },
  onStateChange() {
    rerenderIfMounted();
  },
});

function refreshConnectedDevices() {
  try {
    devicesCache = getConnectedDeviceList() || [];
    if (!bridge.config.deviceAddr && devicesCache.length > 0) {
      const band10 =
        devicesCache.find((d) => /10\s*pro|band/i.test(d.name || "")) || devicesCache[0];
      bridge.updateConfig({ deviceAddr: band10.addr });
    }
  } catch (err) {
    bridge._log(`读取已连接设备失败: ${err?.message || err}`);
  }
}

function rerenderIfMounted() {
  if (!activeElementId) return;
  renderPluginUi(activeElementId);
}

function renderPluginUi(elementId) {
  const root = new Element("div", null)
    .flex()
    .flexDirection("column")
    .padding(12);

  const statusText = bridge.wsConnected
    ? `● 已连接 T3 (${bridge.getEnrichedApprovals().length} 项待批阅)`
    : `○ 未连接${bridge.lastError ? `：${bridge.lastError}` : ""}`;

  root.child(new Element("p", "T3 批阅 · 小米手环 10 Pro 手机桥接"));
  root.child(new Element("p", statusText));

  // 1. 当前手环设备
  const currentDev = devicesCache.find((d) => d.addr === bridge.config.deviceAddr);
  root.child(
    new Element(
      "p",
      `当前手环：${currentDev ? `${currentDev.name} (${currentDev.addr})` : bridge.config.deviceAddr || "未检测到已连接手环"}`,
    ),
  );
  root.child(
    new Element("button", "刷新已连接手环").on("click", "btn_refresh_devices"),
  );

  // 2. T3 Connect 隧道地址
  root.child(new Element("p", "T3 Connect 地址（例如 https://xxx.connect.t3.codes）"));
  root.child(
    new Element("input", bridge.config.serverUrl || "").on("change", "input_server_url"),
  );

  // 3. 方式一：配对码一键换取最小权限 Token
  root.child(new Element("p", "T3 配对码（一次性，点下方按钮换取长期 Token）"));
  root.child(
    new Element("input", pairingCodeDraft).on("change", "input_pairing_code"),
  );
  root.child(
    new Element("button", "用配对码换取 Token").on("click", "btn_exchange_token"),
  );

  // 4. 方式二：直接粘贴 Bearer Token
  root.child(new Element("p", "Bearer Access Token（已换取会自动填入，也可手动粘贴）"));
  root.child(
    new Element("input", bridge.config.accessToken || "").on("change", "input_access_token"),
  );

  // 5. 安全与通知开关
  root.child(
    new Element(
      "button",
      `高危操作禁止手环直批：${bridge.config.blockHighRiskOnWatch ? "已开启（推荐）" : "已关闭"}`,
    ).on("click", "btn_toggle_safety"),
  );
  root.child(
    new Element(
      "button",
      `手环焦点通知提醒：${bridge.config.enableFocusNotification ? "已开启" : "已关闭"}`,
    ).on("click", "btn_toggle_notify"),
  );

  // 6. 连接控制
  const controlRow = new Element("div", null).flex().flexDirection("row");
  if (bridge.wsConnected) {
    controlRow.child(new Element("button", "断开连接").on("click", "btn_disconnect"));
    controlRow.child(new Element("button", "立即同步到手环").on("click", "btn_sync_watch"));
  } else {
    controlRow.child(new Element("button", "连接 T3 并监听").on("click", "btn_connect"));
  }
  root.child(controlRow);

  // 7. 待批阅摘要 & 运行日志
  const pending = bridge.getEnrichedApprovals();
  if (pending.length > 0) {
    root.child(new Element("p", `--- 待批阅 (${pending.length}) ---`));
    for (const item of pending.slice(0, 5)) {
      root.child(
        new Element(
          "p",
          `[${item.blocked ? "高危锁定" : item.risk}] ${item.threadTitle}: ${item.prompt}`,
        ),
      );
    }
  }

  if (bridge.logs.length > 0) {
    root.child(new Element("p", "--- 最近日志 ---"));
    for (const line of bridge.logs.slice(0, 6)) {
      root.child(new Element("p", line));
    }
  }

  render(elementId, root);
}

export const lifecycle = {
  async onLoad() {
    refreshConnectedDevices();
    bridge._log("T3 Band Approver 插件已加载");
  },
};

export const event = {
  async onEvent(eventType, eventPayload) {
    if (eventType === "interconnect-message") {
      bridge.handleWatchMessage(eventPayload);
      return "";
    }
    if (eventType === "plugin-message") {
      bridge.handleWsPluginEvent(eventPayload);
      return "";
    }
    if (eventType === "timer") {
      bridge.handleTimerEvent(eventPayload);
      return "";
    }
    if (eventType === "device-action") {
      refreshConnectedDevices();
      return "";
    }
    return "";
  },

  async onUiEvent(eventId, _uiEvent, eventPayload) {
    const val = typeof eventPayload === "string" ? eventPayload : "";

    switch (eventId) {
      case "input_server_url":
        bridge.updateConfig({ serverUrl: val.trim() });
        break;
      case "input_pairing_code":
        pairingCodeDraft = val.trim();
        break;
      case "input_access_token":
        bridge.updateConfig({ accessToken: val.trim() });
        break;
      case "btn_refresh_devices":
        refreshConnectedDevices();
        break;
      case "btn_toggle_safety":
        bridge.updateConfig({
          blockHighRiskOnWatch: !bridge.config.blockHighRiskOnWatch,
        });
        break;
      case "btn_toggle_notify":
        bridge.updateConfig({
          enableFocusNotification: !bridge.config.enableFocusNotification,
        });
        break;
      case "btn_exchange_token":
        try {
          const res = await exchangePairingCode(bridge.config.serverUrl, pairingCodeDraft);
          pairingCodeDraft = "";
          bridge.updateConfig({ accessToken: res.accessToken });
          bridge._log("配对成功，已获取最小权限 Bearer Token");
        } catch (err) {
          bridge._log(err?.message || String(err));
        }
        break;
      case "btn_connect":
        refreshConnectedDevices();
        bridge.connect();
        break;
      case "btn_disconnect":
        bridge.disconnect();
        break;
      case "btn_sync_watch":
        bridge.pushStateToWatch();
        break;
      default:
        break;
    }

    rerenderIfMounted();
    return "";
  },

  async onUiRender(elementId) {
    activeElementId = elementId;
    refreshConnectedDevices();
    renderPluginUi(elementId);
  },

  async onCardRender(cardId) {
    const count = bridge.getEnrichedApprovals().length;
    const text = bridge.wsConnected
      ? `T3 在线 · ${count} 项待批阅`
      : "T3 未连接 · 点开配置";
    renderToTextCard(cardId, text);
  },
};
