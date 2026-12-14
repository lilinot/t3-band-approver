#!/usr/bin/env node
/**
 * Local interactive simulator for:
 *   Mock T3 Code Server <-> T3BandBridge (Android AstroBox plugin core) <-> Mi Band 10 Pro (336x480) UI
 *
 * Protocol V2 only. The band exchanges `{v:2,t:"sync"|"page"|"ping"|"decide"}`
 * and the phone answers with `state` / `ack` packets.
 *
 * Run: `npm run sim` then open http://127.0.0.1:4173 in your browser.
 */

import http from "node:http";
import { T3BandBridge } from "../astrobox-plugin/src/bridge.js";

const PORT = Number(process.env.PORT || 4173);

let simSeq = 1;
const mockThreads = new Map();
const mockDetails = new Map();
let lastWatchState = {
  v: 2,
  t: "state",
  online: false,
  syncedAt: 0,
  seq: 0,
  page: 1,
  pageSize: 3,
  total: 0,
  hasMore: false,
  items: [],
};
let lastAck = null;
let lastNotification = null;
const eventLog = [];

function pushLog(msg) {
  eventLog.unshift(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
  if (eventLog.length > 60) eventLog.length = 60;
}

function safeParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

let bridge;
let shellSubId = null;

function emitToBridge(frameObj) {
  bridge.handleWsPluginEvent(
    JSON.stringify({ id: 1, type: "text", data: JSON.stringify(frameObj) }),
  );
}

bridge = new T3BandBridge({
  wsConnect() {
    return { id: 1 };
  },
  wsSendText(_id, text) {
    const req = safeParse(text);
    if (!req) return;

    if (req.tag === "orchestration.subscribeShell") {
      shellSubId = req.id;
      emitToBridge({
        _tag: "Chunk",
        requestId: shellSubId,
        values: [
          {
            kind: "snapshot",
            snapshot: { threads: [...mockThreads.values()] },
          },
        ],
      });
      return;
    }

    if (req.tag === "orchestration.getThreadProjection") {
      const detail = mockDetails.get(req.payload.threadId);
      emitToBridge({
        _tag: "Exit",
        requestId: req.id,
        exit: {
          _tag: "Success",
          value: { items: detail ? [{ item: detail }] : [] },
        },
      });
      return;
    }

    if (req.tag === "orchestration.dispatchCommand" && req.payload?.type === "runtime-request.respond") {
      const { threadId, requestId, decision, commandId } = req.payload;
      pushLog(`T3 服务端收到批阅: ${requestId} => ${decision} (commandId=${commandId || "-"})`);
      const thread = mockThreads.get(threadId);
      if (thread) {
        thread.pendingRuntimeRequest = null;
      }
      mockDetails.delete(threadId);
      emitToBridge({
        _tag: "Exit",
        requestId: req.id,
        exit: { _tag: "Success", value: {} },
      });
      if (shellSubId && thread) {
        emitToBridge({
          _tag: "Chunk",
          requestId: shellSubId,
          values: [{ kind: "thread.updated", sequence: simSeq++, location: "active", thread }],
        });
      }
    }
  },
  wsClose() {},
  sendToWatch(_addr, _pkg, data) {
    const parsed = safeParse(data);
    if (!parsed) return;
    if (parsed.t === "state") {
      lastWatchState = parsed;
      const pages = Math.max(1, Math.ceil((parsed.total || 0) / (parsed.pageSize || 1)));
      pushLog(`蓝牙发送 -> 手环: state 第 ${parsed.page}/${pages} 页, 共 ${parsed.total} 项, online=${parsed.online}`);
    } else if (parsed.t === "ack") {
      lastAck = parsed;
      pushLog(`蓝牙回执 -> 手环: ack ${parsed.status} (${parsed.id}) ${parsed.msg || ""}`.trim());
    } else {
      pushLog(`蓝牙发送 -> 手环: ${parsed.t || "unknown"}`);
    }
  },
  registerWatchRecv() {},
  sendNotification(_addr, message) {
    lastNotification = message;
    pushLog(`焦点通知 -> 手环: ${message.title}`);
  },
  removeNotification() {
    lastNotification = null;
    pushLog("焦点通知已自动清除");
  },
  setTimeout() {
    return 1;
  },
  clearTimer() {},
  onLog(line) {
    pushLog(line);
  },
});

bridge.updateConfig({
  serverUrl: "https://sim.connect.t3.codes",
  accessToken: "sim-token",
  deviceAddr: "MI-BAND-10-PRO-SIM",
  envLabel: "T3 Connect",
});
bridge.connect();

function addMockApproval(preset) {
  const idNum = simSeq++;
  const threadId = `thr_${idNum}`;
  const requestId = `req_${idNum}`;

  const presets = {
    test: {
      title: "修复支付单元测试",
      requestKind: "command",
      prompt: "npm test -- tests/payment.test.ts",
      reason: "运行单元测试验证修复效果",
    },
    edit: {
      title: "重构手环批阅组件",
      requestKind: "file-change",
      prompt: "Modify watch-app/src/pages/index/index.ux (+24 -8)",
      reason: "优化小米手环 10 Pro 按钮间距",
    },
    danger: {
      title: "清理旧构建缓存",
      requestKind: "command",
      prompt: "rm -rf ./dist && git push --force origin main",
      reason: "强制清理并覆盖远程分支",
    },
  };

  const chosen = presets[preset] || presets.test;
  const thread = {
    id: threadId,
    title: chosen.title,
    pendingRuntimeRequest: {
      id: requestId,
      kind: chosen.requestKind,
      createdAt: new Date().toISOString(),
    },
  };
  mockThreads.set(threadId, thread);
  mockDetails.set(threadId, {
    type: "approval_request",
    requestId,
    requestKind: chosen.requestKind,
    prompt: chosen.prompt,
    reason: chosen.reason,
  });

  if (shellSubId) {
    emitToBridge({
      _tag: "Chunk",
      requestId: shellSubId,
      values: [{ kind: "thread.updated", sequence: simSeq++, location: "active", thread }],
    });
  }
}

// Seed two sample approvals on boot
addMockApproval("test");
addMockApproval("danger");

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>小米手环 10 Pro · T3 批阅仿真器 (Protocol V2)</title>
<style>
  * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; background: #0f172a; color: #e2e8f0; display: flex; gap: 28px; padding: 28px; flex-wrap: wrap; justify-content: center; }
  .band-bezel { width: 364px; height: 508px; border-radius: 54px; background: #1e293b; padding: 14px; box-shadow: 0 24px 60px rgba(0,0,0,.6); border: 2px solid #475569; }
  .band-screen { width: 336px; height: 480px; border-radius: 42px; background: #0b0d12; padding: 18px 14px; display: flex; flex-direction: column; overflow: hidden; }
  .header { display: flex; justify-content: space-between; align-items: center; height: 38px; margin-bottom: 8px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #22c55e; display: inline-block; margin-right: 6px; }
  .dot.off { background: #64748b; }
  .pill { background: #1f2937; color: #93c5fd; border: 0; border-radius: 14px; padding: 5px 12px; cursor: pointer; font-size: 13px; }
  .pager { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .pager button { width: 46px; height: 30px; border-radius: 10px; border: 0; background: #1e2430; color: #e5e7eb; cursor: pointer; font-weight: 700; }
  .badges { display: flex; gap: 6px; margin-bottom: 6px; flex-wrap: wrap; }
  .badge { font-size: 12px; padding: 3px 8px; border-radius: 8px; color: #fff; }
  .b-kind { background: #1d3557; } .b-low { background: #14532d; } .b-medium { background: #78350f; } .b-high { background: #7f1d1d; }
  .title { color: #94a3b8; font-size: 13px; margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .detail { flex: 1; background: #141923; border-radius: 14px; padding: 10px; overflow-y: auto; margin-bottom: 10px; font-size: 15px; line-height: 1.45; word-break: break-word; }
  .reason { color: #fbbf24; font-size: 13px; margin-top: 8px; }
  .trunc { color: #fca5a5; font-size: 12px; margin-top: 8px; }
  .act-row { display: flex; gap: 10px; margin-bottom: 8px; }
  .btn { flex: 1; height: 50px; border: 0; border-radius: 16px; color: #fff; font-size: 17px; font-weight: 700; cursor: pointer; }
  .btn-no { background: #dc2626; } .btn-yes { background: #16a34a; }
  .locked { color: #fca5a5; font-size: 13px; text-align: center; padding: 12px; }
  .panel { width: 440px; background: #111827; border: 1px solid #334155; border-radius: 16px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
  .panel h2 { margin: 0; font-size: 17px; }
  .panel button { background: #2563eb; color: #fff; border: 0; border-radius: 10px; padding: 9px 12px; cursor: pointer; }
  .panel button.danger { background: #b91c1c; }
  .panel button.ghost { background: #1e293b; color: #93c5fd; }
  .notify, .ack { background: #1e293b; border-left: 4px solid #38bdf8; padding: 10px; border-radius: 8px; font-size: 13px; }
  .ack { border-left-color: #22c55e; font-family: monospace; font-size: 12px; }
  .log { background: #020617; border-radius: 10px; padding: 10px; height: 200px; overflow-y: auto; font-family: monospace; font-size: 12px; line-height: 1.5; }
</style>
</head>
<body>
  <div class="band-bezel">
    <div class="band-screen" id="screen"></div>
  </div>
  <div class="panel">
    <h2>T3 Connect + 安卓 AstroBox 仿真控制台 (Protocol V2)</h2>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button onclick="sync()">同步 (sync)</button>
      <button class="ghost" onclick="ping()">PING 自检</button>
      <button class="ghost" onclick="stepPage(1)">下一页 (page)</button>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button onclick="spawn('test')">+ 派发普通命令审批</button>
      <button onclick="spawn('edit')">+ 派发改文件审批</button>
      <button class="danger" onclick="spawn('danger')">+ 派发高危命令 (拦截)</button>
    </div>
    <div class="notify" id="notify">暂无焦点通知</div>
    <div class="ack" id="ack">最近回执: 无</div>
    <div class="log" id="log"></div>
  </div>
<script>
let idx = 0;
let cached = { items: [], total: 0, page: 1, pageSize: 3, hasMore: false, online: false, env: "" };

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function api(path, body) {
  const options = body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : {};
  const response = await fetch(path, options);
  return response.json();
}

async function sendWatch(payload) {
  return api("/api/watch", payload);
}

async function spawn(preset) {
  await api("/api/spawn", { preset });
  await refresh();
}

async function sync() {
  await sendWatch({ v: 2, t: "sync" });
  await refresh();
}

async function ping() {
  await sendWatch({ v: 2, t: "ping", n: Date.now() % 100000 });
  await refresh();
}

async function stepPage(delta) {
  const next = Math.max(1, (cached.page || 1) + delta);
  await sendWatch({ v: 2, t: "page", page: next });
  idx = delta > 0 ? 0 : 99;
  await refresh();
}

async function decide(item, decision) {
  await sendWatch({
    v: 2,
    t: "decide",
    id: item.id,
    tid: item.tid,
    rev: item.rev,
    d: decision,
    opId: "sim-" + Date.now() + "-" + Math.random().toString(16).slice(2, 8),
  });
  await refresh();
}

async function refresh() {
  const data = await api("/api/state");
  const st = data.watchState || {};
  cached = {
    items: Array.isArray(st.items) ? st.items : [],
    total: Number.isFinite(st.total) ? st.total : 0,
    page: Number.isFinite(st.page) ? st.page : 1,
    pageSize: Number.isFinite(st.pageSize) ? st.pageSize : 3,
    hasMore: Boolean(st.hasMore),
    online: Boolean(st.online),
    env: st.env || "T3 Connect (Sim)",
  };
  const items = cached.items;
  if (idx >= items.length) idx = Math.max(0, items.length - 1);
  if (idx < 0) idx = 0;
  const item = items[idx];
  const el = document.getElementById("screen");

  const header =
    '<div class="header"><div><span class="dot ' + (cached.online ? "" : "off") + '"></span><b>' +
    esc(cached.env) +
    '</b></div><button class="pill" onclick="sync()">同步</button></div>';

  if (!item) {
    el.innerHTML = header +
      '<div style="flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;">' +
      '<div style="font-size:44px;color:#22c55e">✓</div><h3>暂无待批阅</h3>' +
      '<p style="color:#94a3b8;font-size:13px">所有 Agent 请求已处理完毕</p></div>';
  } else {
    const risk = item.risk || "low";
    const riskCls = risk === "high" ? "b-high" : risk === "medium" ? "b-medium" : "b-low";
    const acts = Array.isArray(item.acts) ? item.acts : [];
    const canAccept = acts.indexOf("accept") !== -1;
    const canDecline = acts.indexOf("decline") !== -1;
    const riskText = item.riskNote ? item.riskNote : risk;

    const pager =
      '<div class="pager"><button onclick="stepPage(-1)">&lt;</button>' +
      '<span>第 ' + cached.page + ' 页 · 待批 ' + cached.total + ' 项 · 本页 ' + (idx + 1) + '/' + items.length + '</span>' +
      '<button onclick="stepPage(1)">&gt;</button></div>';

    const badges =
      '<div class="badges"><span class="badge b-kind">' + esc(item.k) + '</span>' +
      '<span class="badge ' + riskCls + '">' + esc(riskText) + '</span>' +
      (item.trunc ? '<span class="badge b-medium">已截断</span>' : '') +
      '</div>';

    let actions;
    if (canAccept || canDecline) {
      actions = '<div class="act-row">' +
        (canDecline ? '<button class="btn btn-no" id="bNo">拒绝</button>' : '') +
        (canAccept ? '<button class="btn btn-yes" id="bYes">批准</button>' : '') +
        '</div>';
    } else {
      actions = '<div class="locked">该请求仅允许在手机 T3 处理</div>';
    }

    el.innerHTML = header + pager + badges +
      '<div class="title">' + esc(item.title) + '</div>' +
      '<div class="detail"><div>' + esc(item.p) + '</div>' +
      (item.r ? '<div class="reason">原因: ' + esc(item.r) + '</div>' : '') +
      (item.trunc ? '<div class="trunc">内容已截断，完整内容请在手机 T3 查看</div>' : '') +
      '</div>' + actions;

    const no = document.getElementById("bNo");
    if (no) no.onclick = () => decide(item, "decline");
    const yes = document.getElementById("bYes");
    if (yes) yes.onclick = () => decide(item, "accept");
  }

  document.getElementById("notify").innerHTML = data.notification
    ? '<b>小米焦点通知（已推手环）：</b><br>' + esc(data.notification.title) + '<br>' + esc(data.notification.body)
    : "暂无焦点通知（全部批阅完成后自动清除）";

  document.getElementById("ack").textContent = data.ack
    ? "最近回执: " + data.ack.status + " · " + (data.ack.id || "-") + " · " + (data.ack.msg || "")
    : "最近回执: 无";

  document.getElementById("log").innerHTML = (data.logs || []).map((line) => esc(line)).join("<br>");
}

sync();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(HTML);
    return;
  }
  if (req.method === "GET" && req.url === "/api/state") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        watchState: lastWatchState,
        ack: lastAck,
        notification: lastNotification,
        logs: eventLog,
      }),
    );
    return;
  }
  if (req.method === "POST" && (req.url === "/api/spawn" || req.url === "/api/watch")) {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
        return;
      }
      try {
        if (req.url === "/api/spawn") {
          addMockApproval(body.preset);
        } else {
          bridge.handleWatchMessage(JSON.stringify(body));
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end("Not Found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`✅ 小米手环 10 Pro · T3 批阅仿真器 (Protocol V2) 已启动: http://127.0.0.1:${PORT}`);
});
