#!/usr/bin/env node
/**
 * One-command helper to exchange a T3 Connect pairing code for a scoped Bearer Token
 * (`orchestration:read orchestration:operate`), ready to paste into the Android AstroBox plugin.
 *
 * Usage:
 *   node scripts/pair-t3.mjs https://<your-tunnel>.connect.t3.codes <PAIRING_CODE>
 */

import { exchangePairingCode, normalizeT3Endpoints } from "../astrobox-plugin/src/t3-rpc.js";

const [, , serverUrl, pairingCode] = process.argv;

if (!serverUrl || !pairingCode) {
  console.error("用法: node scripts/pair-t3.mjs <T3_CONNECT_URL> <PAIRING_CODE>");
  console.error("示例: node scripts/pair-t3.mjs https://abc123.connect.t3.codes ABCD-1234");
  process.exit(1);
}

try {
  const { httpBase, wsUrl } = normalizeT3Endpoints(serverUrl);
  console.log(`正在向 ${httpBase}/oauth/token 换取最小权限 Token...`);
  const result = await exchangePairingCode(serverUrl, pairingCode);
  console.log("\n✅ 配对成功！请将以下两项填入安卓手机 AstroBox 的「T3 批阅」插件：\n");
  console.log(`T3 Connect 地址:  ${httpBase}`);
  console.log(`WebSocket 地址:   ${wsUrl}`);
  console.log(`Bearer Token:     ${result.accessToken}`);
  console.log(`权限范围 (scope): ${result.scope}`);
  if (result.expiresIn) {
    console.log(`有效期 (秒):      ${result.expiresIn}`);
  }
} catch (err) {
  console.error(`\n❌ ${err?.message || err}`);
  process.exit(1);
}
