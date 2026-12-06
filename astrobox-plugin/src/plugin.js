/**
 * AstroBox API Level 4 Plugin Entry (`psys-world-v4-storage`)
 *
 * Runs on Android AstroBox (and desktop/iOS AstroBox).
 * Bridges T3 Code (via T3 Connect HTTPS/WSS tunnel) <-> Xiaomi Smart Band 10 Pro QuickApp (`com.t3band.approver`).
 *
 * Note on AstroBox ComponentizeJS bindings:
 *   - WIT enums preserve the case declared in each interface (e.g. 'DIV' and 'plugin-message').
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
import { loadPluginConfig, savePluginConfig } from "./config.js";
import { exchangePairingCode } from "./t3-rpc.js";

let activeElementId = "";
let pairingCodeDraft = "";
let accessTokenDraft = "";
let inputRevision = 0;
let pairingRequest = 0;
let configLoaded = false;
let storageNotice = "";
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
    return hostSetTimeout(BigInt(delayMs), payload);
  },
  clearTimer(timerId) {
    hostClearTimer(timerId);
  },
  onStateChange() {
    rerenderIfMounted();
  },
});

function loadConfigOnce() {
  if (configLoaded) return;
  configLoaded = true;
  let config;
  try {
    config = loadPluginConfig();
  } catch (error) {
    storageNotice = `读取本地配置失败，已使用默认设置（${error?.payload || error?.message || error}）`;
  }
  if (config) bridge.updateConfig(config);
}

function updateSavedConfig(partial) {
  try {
    savePluginConfig({ ...bridge.config, ...partial });
    storageNotice = "";
  } catch (error) {
    storageNotice = `写入本地配置失败，本地文件可能仍为旧配置（${error?.payload || error?.message || error}）`;
  }
  bridge.updateConfig(partial);
}

function stopConnection() {
  if (bridge.wsId !== null || bridge.reconnectTimerId !== null) bridge.disconnect();
  else bridge.manualDisconnect = true;
}

function replaceAccessToken(accessToken) {
  pairingRequest++;
  accessTokenDraft = "";
  pairingCodeDraft = "";
  inputRevision++;
  updateSavedConfig({ accessToken });
  stopConnection();
}

function refreshConnectedDevices() {
  const wasConnected = devicesCache.some((device) => device.addr === bridge.config.deviceAddr);
  const previousAddr = bridge.config.deviceAddr;
  try {
    devicesCache = getConnectedDeviceList();
  } catch (err) {
    bridge._log(`读取已连接设备失败: ${err?.message || err}`);
    return;
  }
  if (!devicesCache.some((device) => device.addr === previousAddr)) {
    const band = devicesCache.find((device) => /10\s*pro|手环\s*10|band/i.test(device.name || ""));
    const device = band || (!previousAddr ? devicesCache[0] : null);
    if (device) updateSavedConfig({ deviceAddr: device.addr });
  }
  if (bridge.wsConnected && (!wasConnected || previousAddr !== bridge.config.deviceAddr) &&
      devicesCache.some((device) => device.addr === bridge.config.deviceAddr)) {
    bridge.pushStateToWatch();
  }
}

function rerenderIfMounted() {
  if (!activeElementId) return;
  renderPluginUi(activeElementId);
}

function extractUiEventValue(raw) {
  const text = raw.trim();
  if (text.startsWith("{")) {
    try {
      const payload = JSON.parse(text);
      if (typeof payload?.value === "string") return payload.value.trim();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Older hosts can pass plain input text, including text beginning with "{".
    }
  }
  return text;
}

function renderPluginUi(elementId) {
  const root = new Element("DIV", null)
    .prop("key", elementId)
    .prop("class", "box-border")
    .flex()
    .flexDirection("COLUMN")
    .widthFull()
    .minWidth(0)
    .padding(12);
  const add = (element) => root.child(
    element.widthFull().minWidth(0).prop("class", "box-border break-words"),
  );
  const input = (id, value, key = id) => new Element("INPUT", value)
    .prop("key", key)
    .on("CHANGE", id);

  const statusText = bridge.wsConnected
    ? `● 已连接 T3 (${bridge.getEnrichedApprovals().length} 项待批阅)`
    : `○ 未连接${bridge.lastError ? `：${bridge.lastError}` : ""}`;

  add(new Element("P", "T3 批阅 · 小米手环 10 Pro 手机桥接"));
  add(new Element("P", statusText));

  // 1. 当前手环设备
  const currentDev = devicesCache.find((d) => d.addr === bridge.config.deviceAddr);
  add(
    new Element(
      "P",
      `当前手环：${currentDev ? `${currentDev.name} (${currentDev.addr})` : "未检测到已连接手环"}`,
    ),
  );
  add(
    new Element("BUTTON", "刷新已连接手环").on("CLICK", "btn_refresh_devices"),
  );

  // 2. T3 Connect 隧道地址
  add(new Element("P", "T3 服务地址（T3 Connect、局域网或 Tailscale）"));
  add(
    input("input_server_url", bridge.config.serverUrl),
  );

  // 3. 方式一：配对码一键换取最小权限 Token
  add(new Element("P", "T3 配对码（一次性，点下方按钮换取长期 Token）"));
  add(
    input("input_pairing_code", pairingCodeDraft, `pairing_code_${inputRevision}`),
  );
  add(
    new Element("BUTTON", "用配对码换取 Token").on("CLICK", "btn_exchange_token"),
  );

  // 4. 方式二：直接粘贴 Bearer Token
  const tokenStatus = bridge.config.accessToken
    ? (storageNotice ? "已设置（请检查本地保存状态）" : "已保存")
    : "未设置";
  add(new Element("P", `Bearer Token：${tokenStatus}`));
  if (storageNotice) add(new Element("P", storageNotice));
  add(
    input("input_access_token", "", `access_token_${inputRevision}`)
      .prop("type", "password").prop("placeholder", "粘贴新 Token").prop("auto-complete", "off"),
  );
  add(new Element("BUTTON", "保存新 Token").on("CLICK", "btn_save_token"));
  if (bridge.config.accessToken || storageNotice) {
    add(new Element("BUTTON", "清空已保存 Token").on("CLICK", "btn_clear_token"));
  }

  // 5. 安全与通知开关
  add(
    new Element(
      "BUTTON",
      `高危操作禁止手环直批：${bridge.config.blockHighRiskOnWatch ? "已开启（推荐）" : "已关闭"}`,
    ).on("CLICK", "btn_toggle_safety"),
  );
  add(
    new Element(
      "BUTTON",
      `手环焦点通知提醒：${bridge.config.enableFocusNotification ? "已开启" : "已关闭"}`,
    ).on("CLICK", "btn_toggle_notify"),
  );

  // 6. 连接控制
  if (bridge.wsConnected) {
    add(new Element("BUTTON", "断开连接").on("CLICK", "btn_disconnect"));
  } else {
    add(new Element("BUTTON", "连接 T3 并监听").on("CLICK", "btn_connect"));
  }
  if (currentDev) {
    add(new Element("BUTTON", "立即同步到手环").on("CLICK", "btn_sync_watch"));
  }

  // 7. 待批阅摘要 & 运行日志
  const pending = bridge.getEnrichedApprovals();
  if (pending.length > 0) {
    add(new Element("P", `--- 待批阅 (${pending.length}) ---`));
    for (const item of pending.slice(0, 5)) {
      add(
        new Element(
          "P",
          `[${item.blocked ? "高危锁定" : item.risk}] ${item.threadTitle}: ${item.prompt}`,
        ),
      );
    }
  }

  if (bridge.logs.length > 0) {
    add(new Element("P", "--- 最近日志 ---"));
    for (const line of bridge.logs.slice(0, 6)) {
      add(new Element("P", line));
    }
  }

  render(elementId, root);
}

// The embedding aborts if an exported callback rejects. Keep error reporting
// independent of the UI so a failed render cannot trigger another render here.
function guardCallback(name, callback, fallback) {
  return async (...args) => {
    try {
      return await callback(...args);
    } catch (error) {
      console.error(`[T3 Band Approver] ${name} failed`, error);
      return fallback;
    }
  };
}

export const lifecycle = {
  onLoad: guardCallback("onLoad", () => {
    loadConfigOnce();
    refreshConnectedDevices();
    bridge._log("T3 Band Approver 插件已加载");
  }),
};

export const event = {
  onEvent: guardCallback("onEvent", (eventType, eventPayload) => {
    if (eventType === "interconnect-message") {
      bridge.handleWatchMessage(eventPayload);
      return "";
    }
    if (eventType === "plugin-message") {
      bridge.handleWsPluginEvent(eventPayload);
      return "";
    }
    if (eventType === "timer") {
      const timer = JSON.parse(eventPayload);
      bridge.handleTimerEvent(timer.payload);
      return "";
    }
    if (eventType === "device-action") {
      refreshConnectedDevices();
      rerenderIfMounted();
      return "";
    }
    return "";
  }, ""),

  onUiEvent: guardCallback("onUiEvent", async (eventId, _uiEvent, value) => {
    switch (eventId) {
      case "input_server_url": {
        const serverUrl = extractUiEventValue(value);
        if (serverUrl === bridge.config.serverUrl) break;
        pairingRequest++;
        stopConnection();
        updateSavedConfig({ serverUrl });
        break;
      }
      case "input_pairing_code":
        pairingCodeDraft = extractUiEventValue(value);
        break;
      case "input_access_token":
        accessTokenDraft = extractUiEventValue(value);
        break;
      case "btn_save_token":
        if (accessTokenDraft) replaceAccessToken(accessTokenDraft);
        else bridge._log("请先粘贴新 Token");
        break;
      case "btn_clear_token":
        replaceAccessToken("");
        break;
      case "btn_refresh_devices":
        refreshConnectedDevices();
        break;
      case "btn_toggle_safety":
        updateSavedConfig({
          blockHighRiskOnWatch: !bridge.config.blockHighRiskOnWatch,
        });
        break;
      case "btn_toggle_notify":
        updateSavedConfig({
          enableFocusNotification: !bridge.config.enableFocusNotification,
        });
        break;
      case "btn_exchange_token": {
        const request = ++pairingRequest;
        try {
          const res = await exchangePairingCode(bridge.config.serverUrl, pairingCodeDraft);
          if (request !== pairingRequest) break;
          replaceAccessToken(res.accessToken);
          bridge._log("配对成功，已获取最小权限 Bearer Token");
        } catch (err) {
          if (request === pairingRequest) bridge._log(err?.message || String(err));
        }
        break;
      }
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
  }, ""),

  onUiRender: guardCallback("onUiRender", (elementId) => {
    loadConfigOnce();
    refreshConnectedDevices();
    renderPluginUi(elementId);
    activeElementId = elementId;
  }),

  onCardRender: guardCallback("onCardRender", (cardId) => {
    const count = bridge.getEnrichedApprovals().length;
    const text = bridge.wsConnected
      ? `T3 在线 · ${count} 项待批阅`
      : "T3 未连接 · 点开配置";
    renderToTextCard(cardId, text);
  }),
};
