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
      return [{ name: "Mi Band 10 Pro", addr: "band" }];
    },
  },
  register: {
    registerInterconnectRecv(addr, pkg) {
      registeredWatch = [addr, pkg];
    },
  },
  interconnect: { sendQaicMessage() {} },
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
  assert.ok(root.children.some((child) => child.direction === "ROW"));
  assert.ok(root.children.some((child) => child.listener?.id === "input_server_url" && child.listener.event === "CHANGE"));
  assert.equal(await event.onUiEvent("input_server_url", "CHANGE", " example.test "), "");
  assert.ok(root.children.some((child) => child.content === "example.test"));
  await event.onUiEvent("input_access_token", "CHANGE", "test-token");
  await event.onUiEvent("btn_connect", "CLICK", "");
  assert.equal(connectionCount, 1);
  await event.onCardRender("card");
  assert.match(card, /T3 在线/);

  await event.onEvent("plugin-message", JSON.stringify({
    eventName: "t3_ws",
    host: true,
    payload: JSON.stringify({ id: 1, type: "closed", code: 1006 }),
  }));
  assert.ok(reconnect);
  assert.equal(await event.onEvent("timer", reconnect), "");
  assert.equal(connectionCount, 2);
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
    assert.equal(await event.onEvent("device-action", ""), "");
    assert.equal(await event.onCardRender("card"), undefined);
    assert.equal(log.mock.callCount(), 6);
  } finally {
    renderError = undefined;
    deviceError = undefined;
  }
});
