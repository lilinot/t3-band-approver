#!/usr/bin/env node
/**
 * Live T3 Connect probe CLI:
 * Connects directly to your real T3 Connect server over WSS using your Bearer Token,
 * subscribes to `orchestration.subscribeShell`, fetches any pending approval details,
 * and prints risk assessment exactly as Xiaomi Smart Band 10 Pro will receive them.
 *
 * Usage:
 *   node scripts/live-probe.mjs https://<your-tunnel>.connect.t3.codes <BEARER_TOKEN>
 */

import { T3ApprovalClient, normalizeT3Endpoints } from "../astrobox-plugin/src/t3-rpc.js";
import { assessApprovalRisk } from "../shared/safety.mjs";

const [, , serverUrl, accessToken] = process.argv;

if (!serverUrl || !accessToken) {
  console.error("用法: node scripts/live-probe.mjs <T3_CONNECT_URL> <BEARER_TOKEN>");
  console.error("提示: 如需用配对码换 Token，先运行 node scripts/pair-t3.mjs <URL> <PAIRING_CODE>");
  process.exit(1);
}

if (typeof WebSocket !== "function") {
  console.error("当前 Node 版本不支持内置 WebSocket，请升级至 Node.js 22+");
  process.exit(1);
}

const { wsUrl } = normalizeT3Endpoints(serverUrl);
console.log(`正在连接 ${wsUrl} ...`);

// Node 22 undici WebSocket supports `{ headers }` option
const ws = new WebSocket(wsUrl, {
  headers: {
    Authorization: `Bearer ${accessToken.trim()}`,
  },
});

const client = new T3ApprovalClient({
  sendFrame(text) {
    ws.send(text);
  },
  onApprovalsChanged(items) {
    console.log(`\n=== 实时待批阅队列 (${items.length} 项) ===`);
    if (items.length === 0) {
      console.log("  (当前暂无待批阅操作，等待新请求到来... 按 Ctrl+C 退出)");
      return;
    }
    for (const [i, item] of items.entries()) {
      const risk = assessApprovalRisk(item, { blockHighRiskOnWatch: true });
      const tag = risk.blocked ? "🔒 高危锁定" : risk.risk === "high" ? "⚠️ 高危" : risk.risk === "medium" ? "⚡ 中危" : "✅ 低危";
      console.log(`  [${i + 1}] ${tag} | ${item.threadTitle} (${item.requestKind})`);
      console.log(`      内容: ${item.prompt}`);
      if (item.reason) console.log(`      原因: ${item.reason}`);
      if (risk.riskNote) console.log(`      风险: ${risk.riskNote}`);
    }
  },
});

ws.addEventListener("open", () => {
  console.log("✅ WebSocket 握手成功，开始订阅 T3 Shell 流...");
  client.start();
});

ws.addEventListener("message", (evt) => {
  if (typeof evt.data === "string") {
    client.handleTextFrame(evt.data);
  }
});

ws.addEventListener("error", (err) => {
  console.error("❌ WebSocket 错误:", err?.message || err);
});

ws.addEventListener("close", (evt) => {
  console.log(`连接已关闭 (code=${evt.code}, reason=${evt.reason || "none"})`);
  process.exit(evt.code === 1000 ? 0 : 1);
});
