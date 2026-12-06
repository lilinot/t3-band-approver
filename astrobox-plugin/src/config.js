import { getDirectories } from "wasi:filesystem/preopens@0.2.12";

const CONFIG_FILE = "t3-band-config.json";
const TEMP_CONFIG_FILE = "t3-band-config.tmp";
const MAX_CONFIG_BYTES = 16 * 1024;
const CONFIG_FIELDS = {
  serverUrl: "string",
  accessToken: "string",
  deviceAddr: "string",
  blockHighRiskOnWatch: "boolean",
  enableFocusNotification: "boolean",
};

function withPluginDirectory(callback) {
  const directories = getDirectories();
  try {
    const preopen = directories.find(([, path]) => path === ".");
    if (!preopen) throw new Error("AstroBox 未开放插件目录");
    return callback(preopen[0]);
  } finally {
    for (const [directory] of directories) directory[Symbol.dispose]();
  }
}

export function loadPluginConfig() {
  return withPluginDirectory((directory) => {
    let file;
    try {
      file = directory.openAt({}, CONFIG_FILE, {}, { read: true });
    } catch (error) {
      if (error.payload === "no-entry") return null;
      throw error;
    }

    const bytes = new Uint8Array(MAX_CONFIG_BYTES + 1);
    let length = 0;
    try {
      while (true) {
        const [chunk, eof] = file.read(BigInt(bytes.length - length), BigInt(length));
        bytes.set(chunk, length);
        length += chunk.length;
        if (length > MAX_CONFIG_BYTES) throw new Error("配置文件过大");
        if (eof) break;
        if (chunk.length === 0) throw new Error("配置文件读取未完成");
      }
    } finally {
      file[Symbol.dispose]();
    }

    let config;
    try {
      config = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    } catch {
      // JSON/UTF-8 errors can contain fragments of the file, including the token.
      throw new Error("配置文件格式无效");
    }
    if (!config || Object.entries(CONFIG_FIELDS).some(([key, type]) => typeof config[key] !== type)) {
      throw new Error("配置文件缺少有效字段");
    }
    return Object.fromEntries(Object.keys(CONFIG_FIELDS).map((key) => [key, config[key]]));
  });
}

export function savePluginConfig(config) {
  const fields = Object.fromEntries(Object.keys(CONFIG_FIELDS).map((key) => [key, config[key]]));
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  if (bytes.length > MAX_CONFIG_BYTES) throw new Error("配置文件过大");

  withPluginDirectory((directory) => {
    try {
      const file = directory.openAt({}, TEMP_CONFIG_FILE, { create: true, truncate: true }, { write: true });
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const written = Number(file.write(bytes.subarray(offset), BigInt(offset)));
          if (written === 0) throw new Error("配置文件写入未完成");
          offset += written;
        }
        file.syncData();
      } finally {
        file[Symbol.dispose]();
      }
      directory.renameAt(TEMP_CONFIG_FILE, directory, CONFIG_FILE);
    } catch (error) {
      try {
        directory.unlinkFileAt(TEMP_CONFIG_FILE);
      } catch (cleanupError) {
        if (cleanupError.payload !== "no-entry") {
          throw new AggregateError([error, cleanupError], "写入配置及清理临时文件失败");
        }
      }
      throw error;
    }
  });
}
