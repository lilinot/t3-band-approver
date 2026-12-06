/**
 * Build & package script for the AstroBox API Level 4 JS plugin.
 *
 * Modes:
 *   node scripts/build.mjs --bundle-only   -> bundle local ESM modules into dist/plugin.bundle.js (no Rust needed)
 *   node scripts/build.mjs                 -> bundle + compile WebAssembly component into dist/plugin.wasm
 *   node scripts/build.mjs --package       -> build + package dist/ into T3-Band-Approver-<version>.abp (zip)
 */

import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const bundleOnly = process.argv.includes("--bundle-only");
const shouldPackage = process.argv.includes("--package");

/**
 * Zero-dependency ESM bundler for local relative imports.
 * Preserves `astrobox:psys-host-v4/*` imports at the top of the single output file.
 */
async function bundleEntry(entryPath) {
  const visited = new Set();
  const hostImports = [];
  const bodies = [];

  async function visit(filePath) {
    const abs = resolve(filePath);
    if (visited.has(abs)) return;
    visited.add(abs);

    const raw = await readFile(abs, "utf8");
    const lines = raw.split(/\r?\n/);
    const localDeps = [];
    const kept = [];

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // Multi-line or single-line import statement
      if (/^\s*import\s/.test(line)) {
        let stmt = line;
        while (!/from\s+["'][^"']+["']\s*;?\s*$/.test(stmt) && i + 1 < lines.length) {
          i += 1;
          stmt += "\n" + lines[i];
        }
        const match = stmt.match(/from\s+["']([^"']+)["']/);
        if (match) {
          const spec = match[1];
          if (spec.startsWith(".")) {
            localDeps.push(resolve(dirname(abs), spec));
          } else {
            hostImports.push(stmt.trim());
          }
          i += 1;
          continue;
        }
      }
      kept.push(line);
      i += 1;
    }

    for (const dep of localDeps) {
      await visit(dep);
    }

    let body = kept.join("\n");
    const isEntry = abs === resolve(entryPath);
    if (!isEntry) {
      // Strip `export ` keywords from inlined helper modules
      body = body.replace(/^export\s+(?=(const|let|var|async\s+function|function|class)\b)/gm, "");
    }
    bodies.push(`// --- bundled: ${abs.replace(resolve(root, ".."), "").replaceAll("\\", "/")} ---\n${body}`);
  }

  await visit(entryPath);
  const uniqueHostImports = [...new Set(hostImports)];
  return `${uniqueHostImports.join("\n")}\n\n${bodies.join("\n\n")}\n`;
}

const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
const bundledSource = await bundleEntry(join(root, "src", "plugin.js"));

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await writeFile(join(dist, "plugin.bundle.js"), bundledSource, "utf8");
console.log(`bundled -> ${join(dist, "plugin.bundle.js")} (${bundledSource.length} bytes)`);

if (bundleOnly) {
  process.exit(0);
}

const witDir = join(root, "wit");
try {
  await access(join(witDir, "main.wit"));
} catch {
  console.error(
    `Missing WIT definitions at ${witDir}.\nRun:\n  git clone https://github.com/AstralSightStudios/AstroBox-Plugin-WIT "${witDir}"`,
  );
  process.exit(1);
}

// Match the WASI p2 definitions linked by AstroBox 2.2.6 (Wasmtime 48.0.2).
const wasiWit = "https://raw.githubusercontent.com/bytecodealliance/wasmtime/e9f1ea232fd245aea338ab3eb7d73487ae75cab1/crates/wasi/src/p2/wit/deps";
await Promise.all(["clocks", "filesystem", "io"].map(async (name) => {
  const url = `${wasiWit}/${name}.wit`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}`);
  await writeFile(join(witDir, "deps", `${name}.wit`), await response.text(), "utf8");
}));
await copyFile(join(root, "wit-storage.wit"), join(witDir, "storage.wit"));

// Newer @bytecodealliance/preview2-shim defaults to empty preopens for security.
// Grant read access to the host root so componentize-js's WASI splicer can read `wit/`.
try {
  const fsShim = await import("@bytecodealliance/preview2-shim/filesystem");
  if (typeof fsShim._setPreopens === "function") {
    fsShim._setPreopens(process.platform === "win32" ? { [witDir]: witDir } : { "/": "/" });
  }
} catch {
  // Older preview2-shim versions preopen "/" by default
}

const { componentize } = await import("@bytecodealliance/componentize-js");
const { component } = await componentize(bundledSource, {
  witPath: witDir,
  worldName: "psys-world-v4-storage",
});

await writeFile(join(dist, manifest.entry), component);
await copyFile(join(root, "manifest.json"), join(dist, "manifest.json"));
await rm(join(dist, "plugin.bundle.js"), { force: true });

try {
  await access(join(root, manifest.icon));
  await copyFile(join(root, manifest.icon), join(dist, manifest.icon));
} catch {
  // icon optional
}

console.log(`built -> ${join(dist, manifest.entry)} (${component.length} bytes)`);

if (shouldPackage) {
  const safeName = manifest.name.replaceAll(" ", "-");
  const abp = join(root, `${safeName}-${manifest.version}.abp`);
  await rm(abp, { force: true });

  if (process.platform === "win32") {
    const zipTmp = `${abp}.zip`;
    await rm(zipTmp, { force: true });
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path "${join(dist, "*")}" -DestinationPath "${zipTmp}" -Force`,
      ],
      { stdio: "inherit" },
    );
    await copyFile(zipTmp, abp);
    await rm(zipTmp, { force: true });
  } else {
    execFileSync("zip", ["-r", "-q", abp, "."], { cwd: dist });
  }

  console.log(`packaged -> ${abp}`);
}
