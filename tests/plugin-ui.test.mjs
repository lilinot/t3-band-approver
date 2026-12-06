import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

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
let devices = [{ name: "Mi Band 10 Pro", addr: "band" }];
const watchSends = [];

const host = {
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
    close() {},
  },
};

const key = Symbol.for("t3-band-test-host");
globalThis[key] = host;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const prefix = "astrobox:psys-host-v4/";
    if (!specifier.startsWith(prefix)) return nextResolve(specifier, context);
    const name = specifier.slice(prefix.length);
    const source = `export const { ${Object.keys(host[name]).join(", ")} } = globalThis[Symbol.for("t3-band-test-host")][${JSON.stringify(name)}];`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});
const { lifecycle, event } = await import("../astrobox-plugin/src/plugin.js");
hooks.deregister();
delete globalThis[key];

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
  assert.ok(root.children.some((child) => /高危操作禁止手环直批：已开启/.test(child.content)));
  const safetyLabel = () => root.children.find((child) => child.listener?.id === "btn_toggle_safety").content;
  await event.onUiEvent("btn_toggle_safety", "CLICK", '{"type":"click"}');
  assert.match(safetyLabel(), /已关闭/);
  await event.onUiEvent("btn_toggle_safety", "CLICK", '{"type":"click"}');
  assert.match(safetyLabel(), /已开启/);
  assert.ok(root.children.some((child) => child.listener?.id === "input_server_url" && child.listener.event === "CHANGE"));
  assert.equal(await event.onUiEvent("input_server_url", "CHANGE", " example.test "), "");
  assert.ok(root.children.some((child) => child.content === "example.test"));
  await event.onUiEvent("input_access_token", "CHANGE", "test-token");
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
  assert.equal(input("input_access_token").content, "paired-token");
  assert.notEqual(input("input_access_token").props.key, tokenKey);
  assert.equal(input("input_pairing_code").content, "");
  await event.onUiEvent("input_access_token", "CHANGE", change(" manual-token "));
  assert.equal(input("input_access_token").content, "manual-token");
  await event.onUiEvent("input_access_token", "CHANGE", change(""));
  assert.equal(input("input_access_token").content, "");
});

test("AstroBox device-action refreshes the band and interconnect-message unwraps its JSON text", async () => {
  const pkgName = "com.t3band.approver";
  const payloadText = '{"v":1,"op":"sync"}';
  const message = { addr: "band", pkgName, payloadText, payloadHex: Buffer.from(payloadText).toString("hex") };
  watchSends.length = 0;
  await event.onEvent("interconnect-message", JSON.stringify(message));
  assert.equal(watchSends.length, 1);
  assert.deepEqual(watchSends[0], {
    addr: "band", pkgName, payload: { v: 1, op: "state", ok: true, env: "T3 Connect", err: "", total: 0, items: [] },
  });
  await event.onEvent("interconnect-message", JSON.stringify({ ...message, addr: "another-band" }));
  await event.onEvent("interconnect-message", JSON.stringify({ ...message, pkgName: "other.app" }));
  assert.equal(watchSends.length, 1);

  devices = [];
  await event.onEvent("device-action", JSON.stringify({ action: "disconnected", addr: "band", name: "Mi Band 10 Pro" }));
  assert.ok(root.children.some((child) => child.content === "当前手环：未检测到已连接手环"));
  devices = [{ name: "Mi Band 10 Pro", addr: "new-band" }];
  await event.onEvent("device-action", JSON.stringify({ action: "connected", addr: "new-band", name: "Mi Band 10 Pro" }));
  assert.deepEqual(registeredWatch, ["new-band", pkgName]);
  assert.ok(root.children.some((child) => child.content === "当前手环：Mi Band 10 Pro (new-band)"));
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
