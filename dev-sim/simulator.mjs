#!/usr/bin/env node
/**
 * Local interactive simulator for:
 *   Mock T3 Code Server <-> T3BandBridge (Android AstroBox plugin core) <-> Mi Band 10 Pro (336x480) UI
 *
 * Run: `npm run sim` then open http://127.0.0.1:4173 in your browser.
 */

import http from "node:http";
import { T3BandBridge } from "../astrobox-plugin/src/bridge.js";

const PORT = Number(process.env.PORT || 4173);

let simSeq = 1;
const mockThreads = new Map();
const mockDetails = new Map();
let lastWatchState = { op: "state", ok: true, env: "T3 Connect (Sim)", err: "", total: 0, items: [] };
let lastNotification = null;
const eventLog = [];

function pushLog(msg) {
  eventLog.unshift(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
  if (eventLog.length > 40) eventLog.length = 40;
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
    const req = JSON.parse(text);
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
      const { threadId, requestId, decision } = req.payload;
      pushLog(`T3 服务端收到批阅: ${requestId} => ${decision}`);
      const t = mockThreads.get(threadId);
      if (t) {
        t.pendingRuntimeRequest = null;
      }
      mockDetails.delete(threadId);
      emitToBridge({
        _tag: "Exit",
        requestId: req.id,
        exit: { _tag: "Success", value: {} },
      });
      if (shellSubId && t) {
        emitToBridge({
          _tag: "Chunk",
          requestId: shellSubId,
          values: [{ kind: "thread.updated", sequence: simSeq++, location: "active", thread: t }],
        });
      }
    }
  },
  wsClose() {},
  sendToWatch(_addr, _pkg, data) {
    const parsed = JSON.parse(data);
    if (parsed.op === "state") lastWatchState = parsed;
    pushLog(`蓝牙发送 -> 手环: ${parsed.op} (${parsed.op === "state" ? `${parsed.items.length}项` : parsed.ok ? "成功" : parsed.msg})`);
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

  emitToBridge({
    _tag: "Chunk",
    requestId: shellSubId,
    values: [{ kind: "thread.updated", sequence: simSeq++, location: "active", thread }],
  });
}

// Seed two sample approvals on boot
addMockApproval("test");
addMockApproval("danger");

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>小米手环 10 Pro · T3 批阅仿真器</title>
<style>
  * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; background: #0f172a; color: #e2e8f0; display: flex; gap: 28px; padding: 28px; flex-wrap: wrap; justify-content: center; }
  .band-bezel { width: 364px; height: 508px; border-radius: 54px; background: #1e293b; padding: 14px; box-shadow: 0 24px 60px rgba(0,0,0,.6); border: 2px solid #475569; }
  .band-screen { width: 336px; height: 480px; border-radius: 42px; background: #0b0d12; padding: 18px 14px; display: flex; flex-direction: column; overflow: hidden; }
  .header { display: flex; justify-content: space-between; align-items: center; height: 38px; margin-bottom: 8px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #22c55e; display: inline-block; margin-right: 6px; }
  .pill { background: #1f2937; color: #93c5fd; border: 0; border-radius: 14px; padding: 5px 12px; cursor: pointer; font-size: 13px; }
  .pager { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .pager button { width: 46px; height: 30px; border-radius: 10px; border: 0; background: #1e2430; color: #e5e7eb; cursor: pointer; font-weight: 700; }
  .badges { display: flex; gap: 6px; margin-bottom: 6px; }
  .badge { font-size: 12px; padding: 3px 8px; border-radius: 8px; color: #fff; }
  .b-kind { background: #1d3557; } .b-low { background: #14532d; } .b-medium { background: #78350f; } .b-high { background: #7f1d1d; }
  .detail { flex: 1; background: #141923; border-radius: 14px; padding: 10px; overflow-y: auto; margin-bottom: 10px; font-size: 15px; line-height: 1.45; }
  .reason { color: #fbbf24; font-size: 13px; margin-top: 8px; }
  .act-row { display: flex; gap: 10px; margin-bottom: 8px; }
  .btn { flex: 1; height: 50px; border: 0; border-radius: 16px; color: #fff; font-size: 17px; font-weight: 700; cursor: pointer; }
  .btn-no { background: #dc2626; } .btn-yes { background: #16a34a; }
  .btn-sess { width: 100%; height: 34px; border: 0; border-radius: 12px; background: #1e293b; color: #93c5fd; cursor: pointer; }
  .panel { width: 420px; background: #111827; border: 1px solid #334155; border-radius: 16px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
  .panel h2 { margin: 0; font-size: 17px; }
  .panel button { background: #2563eb; color: #fff; border: 0; border-radius: 10px; padding: 9px 12px; cursor: pointer; }
  .panel button.danger { background: #b91c1c; }
  .notify { background: #1e293b; border-left: 4px solid #38bdf8; padding: 10px; border-radius: 8px; font-size: 13px; }
  .log { background: #020617; border-radius: 10px; padding: 10px; height: 220px; overflow-y: auto; font-family: monospace; font-size: 12px; line-height: 1.5; }
</style>
</head>
<body>
  <div class="band-bezel">
    <div class="band-screen" id="screen"></div>
  </div>
  <div class="panel">
    <h2>T3 Connect + 安卓 AstroBox 仿真控制台</h2>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button onclick="spawn('test')">+ 派发普通命令审批</button>
      <button onclick="spawn('edit')">+ 派发改文件审批</button>
      <button class="danger" onclick="spawn('danger')">+ 派发高危命令 (拦截)</button>
    </div>
    <div class="notify" id="notify">暂无焦点通知</div>
    <div class="log" id="log"></div>
  </div>
<script>
let idx = 0;
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) } : {});
  return r.json();
}
async function spawn(preset) { await api('/api/spawn', { preset }); await refresh(); }
async function decide(item, d) {
  await api('/api/watch', { v: 1, op: 'decide', id: item.id, tid: item.tid, d });
  await refresh();
}
async function refresh() {
  const data = await api('/api/state');
  const st = data.watchState;
  const items = st.items || [];
  if (idx >= items.length) idx = Math.max(0, items.length - 1);
  const item = items[idx];
  const el = document.getElementById('screen');
  if (!item) {
    el.innerHTML = '<div class="header"><div><span class="dot"></span><b>'+st.env+'</b></div><button class="pill" onclick="refresh()">刷新</button></div><div style="flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;"><div style="font-size:44px;color:#22c55e">✓</div><h3>暂无待批阅</h3><p style="color:#94a3b8;font-size:13px">所有 Agent 请求已处理完毕</p></div>';
  } else {
    const riskCls = item.blocked || item.risk==='high' ? 'b-high' : item.risk==='medium' ? 'b-medium' : 'b-low';
    const riskTxt = item.blocked ? ('锁定: ' + (item.riskNote || '高危')) : (item.riskNote || '常规');
    el.innerHTML =
      '<div class="header"><div><span class="dot"></span><b>'+st.env+'</b></div><button class="pill" onclick="refresh()">刷新</button></div>' +
      '<div class="pager"><button onclick="idx=Math.max(0,idx-1);refresh()">&lt;</button><span>待批 '+(idx+1)+' / '+st.total+'</span><button onclick="idx=Math.min('+(items.length-1)+',idx+1);refresh()">&gt;</button></div>' +
      '<div class="badges"><span class="badge b-kind">'+item.k+'</span><span class="badge '+riskCls+'">'+riskTxt+'</span></div>' +
      '<div style="color:#94a3b8;font-size:13px;margin-bottom:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">'+item.t+'</div>' +
      '<div class="detail"><div>'+item.p+'</div>'+(item.r ? '<div class="reason">原因: '+item.r+'</div>' : '')+'</div>' +
      (item.blocked
        ? '<div style="color:#fca5a5;font-size:13px;text-align:center;margin-bottom:6px;">高危/隐私项，请在手机 T3 审核</div><div class="act-row"><button class="btn btn-no" id="bNo">直接拒绝</button></div>'
        : '<div class="act-row"><button class="btn btn-no" id="bNo">拒绝</button><button class="btn btn-yes" id="bYes">批准</button></div><button class="btn-sess" id="bSess">本次会话同类放行</button>');
    document.getElementById('bNo').onclick = () => decide(item, 'decline');
    const bYes = document.getElementById('bYes'); if (bYes) bYes.onclick = () => decide(item, 'accept');
    const bSess = document.getElementById('bSess'); if (bSess) bSess.onclick = () => decide(item, 'acceptForSession');
  }
  document.getElementById('notify').innerHTML = data.notification
    ? '<b>小米焦点通知（已推手环）：</b><br>' + data.notification.title + '<br>' + data.notification.body
    : '暂无焦点通知（全部批阅完成后自动清除）';
  document.getElementById('log').innerHTML = data.logs.map(l => l.replace(/</g,'&lt;')).join('<br>');
}
refresh();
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
    res.end(JSON.stringify({ watchState: lastWatchState, notification: lastNotification, logs: eventLog }));
    return;
  }
  if (req.method === "POST" && (req.url === "/api/spawn" || req.url === "/api/watch")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (req.url === "/api/spawn") {
        addMockApproval(body.preset);
      } else {
        bridge.handleWatchMessage(JSON.stringify(body));
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  res.writeHead(404);
  res.end("Not Found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`✅ 小米手环 10 Pro · T3 批阅仿真器已启动: http://127.0.0.1:${PORT}`);
});
