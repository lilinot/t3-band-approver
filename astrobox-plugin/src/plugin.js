/**
 * AstroBox API Level 4 Plugin Entry (`psys-world-v4`)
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
import { exchangePairingCode } from "./t3-rpc.js";

let activeElementId = "";
let pairingCodeDraft = "";
let pairingRevision = 0;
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

function refreshConnectedDevices() {
  try {
    devicesCache = getConnectedDeviceList();
    if (!devicesCache.some((device) => device.addr === bridge.config.deviceAddr)) {
      const band10 =
        devicesCache.find((d) => /10\s*pro|band/i.test(d.name || "")) || devicesCache[0];
      const deviceAddr = band10?.addr || "";
      if (deviceAddr !== bridge.config.deviceAddr) bridge.updateConfig({ deviceAddr });
    }
  } catch (err) {
    bridge._log(`读取已连接设备失败: ${err?.message || err}`);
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
      `当前手环：${currentDev ? `${currentDev.name} (${currentDev.addr})` : bridge.config.deviceAddr || "未检测到已连接手环"}`,
    ),
  );
  add(
    new Element("BUTTON", "刷新已连接手环").on("CLICK", "btn_refresh_devices"),
  );

  // 2. T3 Connect 隧道地址
  add(new Element("P", "T3 Connect 地址（例如 https://xxx.connect.t3.codes）"));
  add(
    input("input_server_url", bridge.config.serverUrl),
  );

  // 3. 方式一：配对码一键换取最小权限 Token
  add(new Element("P", "T3 配对码（一次性，点下方按钮换取长期 Token）"));
  add(
    input("input_pairing_code", pairingCodeDraft, `pairing_code_${pairingRevision}`),
  );
  add(
    new Element("BUTTON", "用配对码换取 Token").on("CLICK", "btn_exchange_token"),
  );

  // 4. 方式二：直接粘贴 Bearer Token
  add(new Element("P", "Bearer Access Token（已换取会自动填入，也可手动粘贴）"));
  add(
    input("input_access_token", bridge.config.accessToken, `access_token_${pairingRevision}`),
  );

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
  if (bridge.config.deviceAddr) {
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
      case "input_server_url":
        bridge.updateConfig({ serverUrl: extractUiEventValue(value) });
        break;
      case "input_pairing_code":
        pairingCodeDraft = extractUiEventValue(value);
        break;
      case "input_access_token":
        bridge.updateConfig({ accessToken: extractUiEventValue(value) });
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
          // Refresh both uncontrolled inputs when their values change outside of typing.
          pairingRevision++;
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
  }, ""),

  onUiRender: guardCallback("onUiRender", (elementId) => {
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
