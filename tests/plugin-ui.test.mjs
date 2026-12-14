import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// AstroBox-Plugin-WIT@61d8681: the UI enums are uppercase even though
// the event-type enum and WebSocket/notification variant tags are lowercase.
function validateEnum(value, cases, name) {
  if (!cases.includes(value)) throw new TypeError(`${value} is not a case of ${name}`);
}

class Element {
  constructor(type, content) {
    validateEnum(type, ["DIV", "P", "INPUT", "BUTTON"], "element-type");
    assert.ok(content == null || typeof content === "string");
    this.type = type;
    this.content = content;
    this.children = [];
    this.props = {};
    this.owned = true;
  }

  flex() {
    assert.ok(this.owned);
    return this;
  }

  flexDirection(direction) {
    validateEnum(direction, ["ROW", "COLUMN"], "flex-direction");
    this.direction = direction;
    return this;
  }

  padding(value) {
    assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffffffff);
    this.paddingPx = value;
    return this;
  }

  prop(name, value) {
    this.props[name] = value;
    return this;
  }

  widthFull() {
    this.width = "100%";
    return this;
  }

  minWidth(value) {
    this.minWidthPx = value;
    return this;
  }

  child(element) {
    assert.ok(this.owned);
    assert.ok(element instanceof Element && element.owned);
    element.owned = false;
    this.children.push(element);
    return this;
  }

  on(event, id) {
    validateEnum(event, ["CLICK", "CHANGE"], "ui.event");
    assert.equal(typeof id, "string");
    this.listener = { event, id };
    return this;
  }
}

let root;
let card;
let renderError;
let deviceError;
let connectionCount = 0;
let registeredWatch;
let reconnect;
let socketCloses = 0;
let devices = [{ name: "Mi Band 10 Pro", addr: "band" }];
const watchSends = [];
const pluginDir = mkdtempSync(join(tmpdir(), "t3-band-test-"));
const configFile = join(pluginDir, "t3-band-config.json");
let renameError;
after(() => rmSync(pluginDir, { recursive: true }));

const host = {
  preopens: {
    getDirectories: () => [[{
      [Symbol.dispose]() {},
      openAt(_pathFlags, path, openFlags, flags) {
        let fd;
        try {
          fd = openSync(join(pluginDir, path), openFlags.truncate && flags.write ? "w" : "r");
        } catch (error) {
          if (error.code === "ENOENT") error.payload = "no-entry";
          throw error;
        }
        return {
          read(length, offset) {
            // Force short reads to exercise the bounded read loop.
            const buffer = new Uint8Array(Math.min(32, Number(length)));
            const count = readSync(fd, buffer, 0, buffer.length, Number(offset));
            return [buffer.subarray(0, count), count < buffer.length];
          },
          write(bytes, offset) {
            return BigInt(writeSync(fd, bytes, 0, bytes.length, Number(offset)));
          },
          syncData() {},
          [Symbol.dispose]: () => closeSync(fd),
        };
      },
      renameAt(from, target, to) {
        assert.equal(this, target);
        if (renameError) throw renameError;
        renameSync(join(pluginDir, from), join(pluginDir, to));
      },
      unlinkFileAt: (path) => unlinkSync(join(pluginDir, path)),
    }, "."]],
  },
  ui: {
    Element,
    render(id, element) {
      if (renderError) throw renderError;
      assert.equal(id, "settings");
      assert.ok(element instanceof Element && element.owned);
      element.owned = false;
      root = element;
    },
    renderToTextCard(id, value) {
      if (renderError) throw renderError;
      assert.equal(id, "card");
      assert.equal(typeof value, "string");
      card = value;
    },
  },
  device: {
    getConnectedDeviceList() {
      if (deviceError) throw deviceError;
      return devices;
    },
  },
  register: {
    registerInterconnectRecv(addr, pkg) {
      registeredWatch = [addr, pkg];
    },
  },
  interconnect: {
    sendQaicMessage(addr, pkgName, payload) {
      watchSends.push({ addr, pkgName, payload: JSON.parse(payload) });
    },
  },
  notification: { send() {}, remove() {} },
  timer: {
    setTimeout(delay, payload) {
      assert.equal(typeof delay, "bigint");
      reconnect = JSON.stringify({ timerId: 7, kind: "timeout", payload });
      return 7n;
    },
    clearTimer(id) {
      assert.equal(id, 7n);
    },
  },
  websocket: {
    connect(options) {
      assert.equal(options.url, "wss://example.test/ws?orchestrationProtocol=2");
      assert.equal(options.headers[0].value, "Bearer test-token");
      return { id: ++connectionCount, protocol: undefined, headers: [] };
    },
    send(id, message) {
      assert.equal(id, connectionCount);
      assert.equal(message.tag, "text");
      assert.equal(typeof message.val, "string");
    },
    close() { socketCloses++; },
  },
};

const key = Symbol.for("t3-band-test-host");
globalThis[key] = host;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const prefix = "astrobox:psys-host-v4/";
    const name = specifier === "wasi:filesystem/preopens@0.2.12"
      ? "preopens"
      : specifier.startsWith(prefix) ? specifier.slice(prefix.length) : null;
    if (!name) return nextResolve(specifier, context);
    const source = `export const { ${Object.keys(host[name]).join(", ")} } = globalThis[Symbol.for("t3-band-test-host")][${JSON.stringify(name)}];`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});
const { lifecycle, event } = await import("../astrobox-plugin/src/plugin.js");
after(() => {
  hooks.deregister();
  delete globalThis[key];
});

test("AstroBox v4 loads, renders, handles UI input and reconnects with the pinned ABI", async () => {
  assert.throws(() => new Element("div", null), /element-type/);
  assert.throws(() => new Element("DIV", null).flexDirection("row"), /flex-direction/);
  assert.throws(() => new Element("BUTTON", "").on("click", "id"), /ui.event/);

  await lifecycle.onLoad();
  assert.deepEqual(registeredWatch, ["band", "com.t3band.approver"]);
  await event.onUiRender("settings");
  assert.equal(root.direction, "COLUMN");
  assert.equal(root.width, "100%");
  assert.equal(root.minWidthPx, 0);
  assert.equal(root.paddingPx, 12);
  assert.equal(root.props.class, "box-border");
  assert.ok(root.children.every((child) => child.width === "100%" && child.minWidthPx === 0));
  assert.ok(root.children.filter((child) => child.type === "P").every((child) => child.props.class.includes("break-words")));
  assert.ok(root.children.some((child) => /高危操作禁止手环直批：始终开启（Fail-Closed 白名单）/.test(child.content)));
  assert.equal(root.children.some((child) => child.listener?.id === "btn_toggle_safety"), false);
  assert.ok(root.children.some((child) => child.listener?.id === "input_server_url" && child.listener.event === "CHANGE"));
  assert.equal(await event.onUiEvent("input_server_url", "CHANGE", " example.test "), "");
  assert.ok(root.children.some((child) => child.content === "example.test"));
  await event.onUiEvent("input_access_token", "CHANGE", "test-token");
  await event.onUiEvent("btn_save_token", "CLICK", "");
  await event.onUiEvent("btn_connect", "CLICK", "");
  assert.equal(connectionCount, 1);
  await event.onCardRender("card");
  assert.match(card, /T3 在线/);

  const closed = JSON.stringify({ id: 1, type: "closed", code: 1006 });
  await event.onEvent("plugin-message", JSON.stringify({ eventName: "t3_ws", payload: closed }));
  await event.onEvent("plugin-message", JSON.stringify({ eventName: "other", host: true, payload: closed }));
  assert.equal(reconnect, undefined);
  await event.onEvent("plugin-message", JSON.stringify({
    eventName: "t3_ws",
    host: true,
    payload: closed,
  }));
  assert.ok(reconnect);
  assert.equal(await event.onEvent("timer", reconnect), "");
  assert.equal(connectionCount, 2);
});

test("AstroBox 2.2.6 CHANGE fields supply the URL, pairing code and token as text", async (t) => {
  const { event } = await import("../astrobox-plugin/src/plugin.js?pair");
  await event.onUiRender("settings");
  const change = (value) => JSON.stringify({ type: "change", value, checked: false });
  const click = JSON.stringify({ type: "click" });
  const input = (id) => root.children.find((child) => child.listener?.id === id);
  const serverKey = input("input_server_url").props.key;
  const tokenKey = input("input_access_token").props.key;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response('{"access_token":"paired-token"}'));

  await event.onUiEvent("input_server_url", "CHANGE", change(" http://127.0.0.1:3773 "));
  await event.onUiEvent("input_pairing_code", "CHANGE", change(" code-123 "));
  assert.equal(input("input_server_url").content, "http://127.0.0.1:3773");
  assert.equal(input("input_server_url").props.key, serverKey);
  assert.equal(input("input_pairing_code").content, "code-123");
  await event.onUiEvent("btn_exchange_token", "CLICK", click);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "http://127.0.0.1:3773/oauth/token");
  assert.equal(new URLSearchParams(options.body).get("subject_token"), "code-123");
  const storedToken = () => JSON.parse(readFileSync(configFile, "utf8")).accessToken;
  assert.equal(storedToken(), "paired-token");
  assert.equal(input("input_access_token").props.type, "password");
  assert.equal(input("input_access_token").content, "");
  assert.ok(root.children.some((child) => child.content === "Bearer Token：已保存"));
  assert.notEqual(input("input_access_token").props.key, tokenKey);
  assert.equal(input("input_pairing_code").content, "");
  await event.onUiEvent("input_access_token", "CHANGE", change(" manual-token "));
  assert.equal(storedToken(), "paired-token");
  await event.onUiEvent("btn_save_token", "CLICK", click);
  assert.equal(storedToken(), "manual-token");
  assert.equal(input("input_access_token").content, "");
});

test("AstroBox device-action refreshes the band and interconnect-message unwraps its JSON text", async () => {
  await event.onUiRender("settings");
  const pkgName = "com.t3band.approver";
  const payloadText = '{"v":2,"t":"sync"}';
  const message = { addr: "band", pkgName, payloadText, payloadHex: Buffer.from(payloadText).toString("hex") };
  watchSends.length = 0;
  await event.onEvent("interconnect-message", JSON.stringify(message));
  assert.equal(watchSends.length, 1);
  const packet = watchSends[0];
  assert.equal(packet.addr, "band");
  assert.equal(packet.pkgName, pkgName);
  assert.equal(packet.payload.v, 2);
  assert.equal(packet.payload.t, "state");
  assert.equal(packet.payload.online, false);
  assert.equal(packet.payload.syncedAt, 0);
  assert.equal(typeof packet.payload.seq, "number");
  assert.equal(packet.payload.page, 1);
  assert.equal(packet.payload.pageSize, 3);
  assert.equal(packet.payload.total, 0);
  assert.equal(packet.payload.hasMore, false);
  assert.equal(packet.payload.env, "T3 Connect");
  assert.deepEqual(packet.payload.items, []);
  await event.onEvent("interconnect-message", JSON.stringify({ ...message, addr: "another-band" }));
  await event.onEvent("interconnect-message", JSON.stringify({ ...message, pkgName: "other.app" }));
  assert.equal(watchSends.length, 1);

  devices = [];
  await event.onEvent("device-action", JSON.stringify({ action: "disconnected", addr: "band", name: "Mi Band 10 Pro" }));
  assert.ok(root.children.some((child) => child.content === "当前手环：未检测到已连接手环"));
  assert.equal(JSON.parse(readFileSync(configFile, "utf8")).deviceAddr, "band");
  devices = [{ name: "Mi Band 10 Pro", addr: "new-band" }];
  await event.onEvent("device-action", JSON.stringify({ action: "connected", addr: "new-band", name: "Mi Band 10 Pro" }));
  assert.deepEqual(registeredWatch, ["new-band", pkgName]);
  assert.ok(root.children.some((child) => child.content === "当前手环：Mi Band 10 Pro (new-band)"));
});

test("saved settings reload, reconnect, and clear the token without erasing other fields", async () => {
  const settings = {
    serverUrl: "https://example.test",
    accessToken: "test-token",
    deviceAddr: "preferred-band",
    blockHighRiskOnWatch: false,
    enableFocusNotification: false,
  };
  writeFileSync(configFile, JSON.stringify(settings));
  const { lifecycle, event } = await import("../astrobox-plugin/src/plugin.js?reload");
  devices = [];
  try {
    await lifecycle.onLoad();
    await event.onUiRender("settings");
    const hasText = (text) => root.children.some((child) => child.content.includes(text));
    assert.equal(hasText("https://example.test"), true);
    assert.equal(hasText("当前手环：未检测到已连接手环"), true);
    assert.equal(hasText("高危操作禁止手环直批：始终开启（Fail-Closed 白名单）"), true);
    assert.equal(hasText("手环焦点通知提醒：已关闭"), true);
    assert.equal(hasText("test-token"), false);
    const connects = connectionCount;
    await event.onUiEvent("btn_connect", "CLICK", "");
    assert.equal(connectionCount, connects + 1);
    const closes = socketCloses;
    await event.onUiEvent("btn_clear_token", "CLICK", "");
    assert.equal(socketCloses, closes + 1);
    assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { ...settings, accessToken: "" });
    const restart = await import("../astrobox-plugin/src/plugin.js?cleared");
    await restart.event.onUiRender("settings");
    assert.equal(hasText("Bearer Token：未设置"), true);
    await restart.event.onUiEvent("btn_connect", "CLICK", "");
    assert.equal(connectionCount, connects + 1);
  } finally {
    devices = [{ name: "Mi Band 10 Pro", addr: "new-band" }];
  }
});

test("changing the server URL clears the saved bearer token", async () => {
  devices = [{ name: "Mi Band 10 Pro", addr: "band" }];
  const settings = {
    serverUrl: "https://old.example.test",
    accessToken: "old-token",
    deviceAddr: "band",
    blockHighRiskOnWatch: false,
    enableFocusNotification: true,
  };
  writeFileSync(configFile, JSON.stringify(settings));
  const { lifecycle, event } = await import("../astrobox-plugin/src/plugin.js?urlclear");
  await lifecycle.onLoad();
  await event.onUiRender("settings");
  await event.onUiEvent("input_server_url", "CHANGE", "https://new.example.test");
  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  assert.equal(saved.serverUrl, "https://new.example.test");
  assert.equal(saved.accessToken, "");
  assert.equal(saved.deviceAddr, "band");
  assert.equal(saved.blockHighRiskOnWatch, false);
  assert.ok(root.children.some((child) => child.content === "Bearer Token：未设置"));
  assert.ok(root.children.some((child) => /服务地址已变更，已清除旧 Token/.test(child.content)));
  devices = [{ name: "Mi Band 10 Pro", addr: "new-band" }];
});

test("invalid JSON falls back to defaults and a failed save reports the issue", async () => {
  writeFileSync(configFile, '{"accessToken":"token-fragment"');
  const { event } = await import("../astrobox-plugin/src/plugin.js?corrupt");
  devices = [];
  try {
    await event.onUiRender("settings");
    const hasText = (text) => root.children.some((child) => child.content.includes(text));
    assert.equal(hasText("读取本地配置失败"), true);
    assert.equal(hasText("高危操作禁止手环直批：始终开启（Fail-Closed 白名单）"), true);
    assert.equal(hasText("token-fragment"), false);
    renameError = new Error("test write failure");
    await event.onUiEvent("input_server_url", "CHANGE", "https://example.test");
    assert.equal(hasText("写入本地配置失败"), true);
    assert.equal(hasText("https://example.test"), true);
    assert.equal(readFileSync(configFile, "utf8"), '{"accessToken":"token-fragment"');
    assert.throws(() => readFileSync(join(pluginDir, "t3-band-config.tmp")), { code: "ENOENT" });
    renameError = undefined;
    await event.onUiEvent("btn_clear_token", "CLICK", "");
    assert.equal(hasText("写入本地配置失败"), false);
    assert.equal(JSON.parse(readFileSync(configFile, "utf8")).serverUrl, "https://example.test");
  } finally {
    renameError = undefined;
    devices = [{ name: "Mi Band 10 Pro", addr: "new-band" }];
  }
});

test("AstroBox v4 entrypoints contain thrown errors and rejected pairing requests", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  renderError = new Error("UI host failed");
  deviceError = new Error("device host failed");
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("network failed"); });
  try {
    // Reporting a device/pairing failure also triggers a render in the existing bridge.
    assert.equal(await lifecycle.onLoad(), undefined);
    assert.equal(await event.onUiRender("settings"), undefined);
    assert.equal(await event.onUiEvent("input_pairing_code", "CHANGE", "test-code"), "");
    assert.equal(await event.onUiEvent("btn_exchange_token", "CLICK", ""), "");
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(await event.onEvent("device-action", '{"action":"connected","addr":"new-band","name":"Mi Band 10 Pro"}'), "");
    assert.equal(await event.onCardRender("card"), undefined);
    assert.equal(log.mock.callCount(), 6);
  } finally {
    renderError = undefined;
    deviceError = undefined;
  }
});
