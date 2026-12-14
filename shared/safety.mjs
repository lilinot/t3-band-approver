/**
 * Fail-Closed approval policy for T3 Code requests shown on Xiaomi Smart Band 10 Pro.
 *
 * The wrist is a notification surface, not a second full T3 client. Only an
 * explicitly allow-listed read-only command may be approved from the band.
 * Everything else is viewable (and usually rejectable) on the band, but the
 * approval decision must happen on the phone/desktop T3 client.
 */

const MAX_SUMMARY_LEN = 180;

const KNOWN_REQUEST_KINDS = new Set([
  "command",
  "file-change",
  "file-read",
  "permission",
  "mcp-elicitation",
  "user_input",
  "user-input",
  "approval",
]);

const REASON_NOTES = {
  user_only: "仅限手机确认",
  detail_not_ready: "审批详情未就绪",
  summary_truncated: "摘要已截断",
  file_change: "文件变更需手机审核",
  unknown_request_kind: "未知请求类型",
  shell_metachar: "包含 shell 元字符",
  encoded_command: "包含编码/动态执行特征",
  privilege_escalation: "包含提权特征",
  sensitive_path: "涉及敏感路径或凭据",
  unclosed_quote: "命令引号未闭合",
  empty_command: "空命令",
  not_whitelisted: "未命中只读白名单",
  destructive_command: "高危破坏性命令",
  whitelisted_read_only: "只读白名单命令",
  non_command_kind: "非只读命令需手机处理",
  unsafe_character: "包含控制符或特殊展开字符",
  path_command: "禁止使用带路径前缀的可执行文件",
};

const SHELL_METACHAR_RE = /[;|&<>`$]|[\r\n\t]/;

// Hard, pre-whitelist rejections. These run before any allow-list match so a
// crafted token can never reach an executable even if a future allow-list entry
// looks similar.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const BIDI_CONTROL_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const SHELL_SPECIAL_RE = /[(){}%*?~]/;

const ENCODED_OR_DYNAMIC_RULES = [
  { re: /(?:^|\s)-enc(?:odedcommand)?(?=\s|=|$)/i, code: "encoded_command" },
  { re: /\bbase64\b/i, code: "encoded_command" },
  { re: /\beval\b/i, code: "encoded_command" },
  { re: /\b(?:bash|sh|zsh|fish)\s+-c\b/i, code: "encoded_command" },
  { re: /\b(?:pwsh|powershell)(?:\.exe)?\s+(?:-c|-command)\b/i, code: "encoded_command" },
  { re: /\bpython(?:3)?(?:\.exe)?\s+-c\b/i, code: "encoded_command" },
  { re: /\bnode(?:\.exe)?\s+-e\b/i, code: "encoded_command" },
  { re: /\bperl(?:\.exe)?\s+-e\b/i, code: "encoded_command" },
];

const PRIVILEGE_RULES = [
  { re: /\bsudo\b/i, code: "privilege_escalation" },
  { re: /\bsu\s+/i, code: "privilege_escalation" },
  { re: /\bdoas\b/i, code: "privilege_escalation" },
  { re: /\bpkexec\b/i, code: "privilege_escalation" },
  { re: /\brunas\b/i, code: "privilege_escalation" },
  { re: /\bStart-Process\b/i, code: "privilege_escalation" },
];

// JavaScript's \s is Unicode-aware while Java's default \s is ASCII-only, so
// the exact whitespace set is spelled out once and mirrored in SafetyPolicy.kt.
const WS =
  "\\t\\n\\x0B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF";

// Any ordinary file whose *suffix* is sensitive must block, regardless of the
// letters that precede the dot (`git diff sample.key` must not slip through a
// `\b`-style boundary). Credential words keep a word-ish boundary so
// `app-credentials.json` matches while `tokenizer` does not.
const SENSITIVE_PATH_RE = new RegExp(
  `(?:^|[^\\w.-])[^${WS}"'\`]*\\.(?:env|npmrc|pypirc|netrc|pem|key|p12|pfx|jks|keystore)(?:\\.[^${WS}"'\`]*)?(?=$|[^\\w.-])` +
    `|(?:^|[^\\w.-])(?:id_rsa|id_ed25519)(?=$|[^a-z0-9])` +
    `|(?:^|[^a-z0-9])(?:credentials|secrets?|tokens?|passwords?|cookies?)(?=$|[^a-z0-9])`,
  "i",
);

const DESTRUCTIVE_RULES = [
  {
    re: /\brm\b(?=[^\n]*(?:--recursive|-[a-z]*r))(?=[^\n]*(?:--force|-[a-z]*f))/i,
    risk: "high",
    code: "destructive_command",
  },
  {
    re: /\b(?:Remove-Item|del|rmdir|rd)\b[^\n]*(?:-Recurse|-Force|\/s|\/q)/i,
    risk: "high",
    code: "destructive_command",
  },
  {
    re: /\bgit\b[^\n]*\bpush\b[^\n]*(?:--force\b|-f\b|--delete\b|\+[\w./-]+|:[\w./-]+)/i,
    risk: "high",
    code: "destructive_command",
  },
  { re: /\bgit\s+reset\s+--hard\b/i, risk: "high", code: "destructive_command" },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, risk: "high", code: "destructive_command" },
  { re: /\bterraform\b[^\n]*\bdestroy\b/i, risk: "high", code: "destructive_command" },
  { re: /\bkubectl\b[^\n]*\bdelete\b/i, risk: "high", code: "destructive_command" },
  { re: /\breg(?:\.exe)?\b[^\n]*\bdelete\b/i, risk: "high", code: "destructive_command" },
  { re: /\bFormat-Volume\b/i, risk: "high", code: "destructive_command" },
  {
    re: /\bgit\s+branch\b[^\n]*(?:-[dDmMf]\b|--delete\b|--move\b|--force\b)/i,
    risk: "high",
    code: "destructive_command",
  },
  {
    re: /\b(?:drop\s+table|drop\s+database|truncate\s+table|delete\s+from\s+\w+)/i,
    risk: "high",
    code: "destructive_command",
  },
  {
    re: /\b(?:chmod\s+-R|chmod\s+(?:0?777|777)|chown\s+-R|mkfs|dd\s+if=|format\s+[a-z]:|diskpart)\b/i,
    risk: "high",
    code: "destructive_command",
  },
  { re: /\bfind\b[^\n]*\s-delete\b/i, risk: "high", code: "destructive_command" },
  {
    re: /\bgit\s+(?:push|merge|rebase|checkout\s+-f)\b/i,
    risk: "medium",
    code: "destructive_command",
  },
  {
    re: /\b(?:npm|pnpm|yarn|pip|cargo)\s+(?:publish|install|add|uninstall)\b/i,
    risk: "medium",
    code: "destructive_command",
  },
  {
    re: /\bdocker\s+(?:rm|rmi|system\s+prune)\b/i,
    risk: "medium",
    code: "destructive_command",
  },
];

function normalizeKind(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeRisk(value) {
  return value === "high" || value === "medium" ? value : "low";
}

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function result(risk, allowWatchApprove, reasons, truncated) {
  const first = reasons[0] || (allowWatchApprove ? "whitelisted_read_only" : "not_whitelisted");
  return {
    risk: normalizeRisk(risk),
    allowWatchApprove: Boolean(allowWatchApprove),
    blocked: !allowWatchApprove,
    riskNote: REASON_NOTES[first] || REASON_NOTES.not_whitelisted,
    reasons,
    truncated: Boolean(truncated),
  };
}

/**
 * Tokenize a single shell-like command without executing it.
 * Returns `{ ok: true, args }` or `{ ok: false, code }`.
 */
export function tokenizeCommand(input) {
  const text = String(input ?? "").trim();
  if (!text) return { ok: false, code: "empty_command" };

  const args = [];
  let current = "";
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (quote) return { ok: false, code: "unclosed_quote" };
  if (hasToken) args.push(current);
  if (args.length === 0) return { ok: false, code: "empty_command" };
  return { ok: true, args };
}

function programName(raw) {
  const value = String(raw || "").replace(/\\/g, "/");
  const base = value.slice(value.lastIndexOf("/") + 1).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat)$/i, "");
}

const GIT_STATUS_FLAGS = new Set([
  "-s",
  "--short",
  "-b",
  "--branch",
  "--porcelain",
  "-u",
  "--untracked-files",
  "--ignored",
]);
const GIT_DIFF_FLAGS = new Set([
  "--stat",
  "--name-only",
  "--name-status",
  "--cached",
  "--staged",
  "--shortstat",
  "--numstat",
]);
const GIT_LOG_FLAGS = new Set(["--oneline", "--stat", "--graph", "--decorate"]);
const GIT_BRANCH_FLAGS = new Set([
  "--list",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--show-current",
  "--merged",
  "--no-merged",
]);
const GIT_SHOW_FLAGS = new Set(["--stat", "--name-only", "--name-status", "--oneline"]);
const GIT_REV_PARSE_FLAGS = new Set([
  "--abbrev-ref",
  "--short",
  "--show-toplevel",
  "--is-inside-work-tree",
  "HEAD",
]);
const LS_FLAGS = new Set(["-l", "-a", "-la", "-al", "-h"]);

function isSafePathToken(token) {
  if (typeof token !== "string" || token.length === 0) return false;
  if (token.startsWith("-")) return false;
  return !SENSITIVE_PATH_RE.test(token);
}

function gitStatusAllowed(args) {
  for (const arg of args) {
    if (GIT_STATUS_FLAGS.has(arg)) continue;
    if (!arg.startsWith("-") && isSafePathToken(arg)) continue;
    return false;
  }
  return true;
}

function gitDiffAllowed(args) {
  for (const arg of args) {
    if (GIT_DIFF_FLAGS.has(arg)) continue;
    if (!arg.startsWith("-") && isSafePathToken(arg)) continue;
    return false;
  }
  return true;
}

function gitLogAllowed(args) {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "-n") {
      if (!/^\d+$/.test(args[index + 1] || "")) return false;
      index += 2;
      continue;
    }
    if (/^-\d+$/.test(arg) || /^--max-count=\d+$/.test(arg)) {
      index += 1;
      continue;
    }
    if (GIT_LOG_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith("-") && isSafePathToken(arg)) {
      index += 1;
      continue;
    }
    return false;
  }
  return true;
}

function gitBranchAllowed(args) {
  // `git branch review-demo` creates a branch. Positional args are never allowed.
  return args.every((arg) => GIT_BRANCH_FLAGS.has(arg));
}

function gitShowAllowed(args) {
  let refs = 0;
  for (const arg of args) {
    if (GIT_SHOW_FLAGS.has(arg)) continue;
    if (arg.startsWith("-")) return false;
    if (!isSafePathToken(arg)) return false;
    refs += 1;
    if (refs > 1) return false;
  }
  return true;
}

function gitRevParseAllowed(args) {
  return args.length > 0 && args.every((arg) => GIT_REV_PARSE_FLAGS.has(arg));
}

function ghAllowed(rest) {
  if (rest.length === 1 && rest[0] === "status") return true;
  if (rest[0] !== "run") return false;
  if (rest[1] === "list") {
    let index = 2;
    while (index < rest.length) {
      const arg = rest[index];
      if ((arg === "--limit" || arg === "-L") && /^\d+$/.test(rest[index + 1] || "")) {
        index += 2;
        continue;
      }
      return false;
    }
    return true;
  }
  if (rest[1] === "view") {
    return rest.length === 3 && /^\d+$/.test(rest[2]);
  }
  return false;
}

function lsAllowed(args) {
  for (const arg of args) {
    if (LS_FLAGS.has(arg)) continue;
    if (!arg.startsWith("-") && isSafePathToken(arg)) continue;
    return false;
  }
  return true;
}

function isWhitelistedCommand(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  const rawProgram = String(args[0] || "");
  if (rawProgram.includes("/") || rawProgram.includes("\\")) return false;
  const program = programName(rawProgram);
  const rest = args.slice(1);

  if (program === "git") {
    const sub = String(rest[0] || "").toLowerCase();
    const subArgs = rest.slice(1);
    switch (sub) {
      case "status":
        return gitStatusAllowed(subArgs);
      case "diff":
        return gitDiffAllowed(subArgs);
      case "log":
        return gitLogAllowed(subArgs);
      case "branch":
        return gitBranchAllowed(subArgs);
      case "show":
        return gitShowAllowed(subArgs);
      case "rev-parse":
        return gitRevParseAllowed(subArgs);
      case "remote":
        return subArgs.length === 0 || (subArgs.length === 1 && /^(?:-v|--verbose)$/i.test(subArgs[0]));
      default:
        return false;
    }
  }

  if (program === "node") {
    return rest.length === 1 && (rest[0] === "-v" || rest[0] === "--version");
  }

  if (program === "gh") return ghAllowed(rest);
  if (program === "pwd" || program === "whoami") return rest.length === 0;
  if (program === "ls" || program === "dir") return lsAllowed(rest);
  return false;
}

function detectHardReject(rawPrompt, rawHaystack, args) {
  if (CONTROL_CHAR_RE.test(rawHaystack) || BIDI_CONTROL_RE.test(rawHaystack)) {
    return "unsafe_character";
  }
  if (SHELL_SPECIAL_RE.test(rawPrompt)) return "unsafe_character";
  // A backslash escape means the policy tokenizer and the real shell can
  // disagree about where a token ends, so fail closed instead of guessing.
  if (rawPrompt.includes("\\")) return "unsafe_character";
  const program = String(args[0] || "");
  if (program.includes("/") || program.includes("\\")) return "path_command";
  return null;
}

function detectDangerousFeatures(haystack) {
  const codes = [];
  if (SHELL_METACHAR_RE.test(haystack)) codes.push("shell_metachar");
  for (const rule of ENCODED_OR_DYNAMIC_RULES) {
    if (rule.re.test(haystack)) {
      codes.push(rule.code);
      break;
    }
  }
  for (const rule of PRIVILEGE_RULES) {
    if (rule.re.test(haystack)) {
      codes.push(rule.code);
      break;
    }
  }
  if (SENSITIVE_PATH_RE.test(haystack)) codes.push("sensitive_path");
  return codes;
}

function classifyDestructive(haystack) {
  for (const rule of DESTRUCTIVE_RULES) {
    if (rule.re.test(haystack)) {
      return { risk: rule.risk, code: rule.code };
    }
  }
  return null;
}

/**
 * Evaluate risk and whether the wrist may approve the request.
 *
 * The second argument is accepted for backwards compatibility but can never
 * relax the fail-closed policy.
 *
 * @param {object} request
 * @returns {{
 *   risk: "low"|"medium"|"high",
 *   allowWatchApprove: boolean,
 *   blocked: boolean,
 *   riskNote: string,
 *   reasons: string[],
 *   truncated: boolean
 * }}
 */
export function assessApprovalRisk(request, _policy = {}) {
  const req = request && typeof request === "object" ? request : {};
  const kind = normalizeKind(req.requestKind ?? req.k);
  const rawPrompt = String(req.prompt ?? req.p ?? "");
  const rawReason = String(req.reason ?? req.r ?? "");
  const prompt = normalizeText(rawPrompt);
  const reason = normalizeText(rawReason);
  const haystack = `${prompt} ${reason}`;
  const rawHaystack = `${rawPrompt} ${rawReason}`;
  const truncated =
    req.truncated === true ||
    req.trunc === true ||
    prompt.length > MAX_SUMMARY_LEN;

  if (req.userOnly === true) {
    return result("high", false, ["user_only"], truncated);
  }

  if (req.detailReady === false) {
    return result("high", false, ["detail_not_ready"], truncated);
  }

  if (truncated) {
    return result("high", false, ["summary_truncated"], true);
  }

  if (kind === "file-change") {
    return result("high", false, ["file_change"], false);
  }

  if (!KNOWN_REQUEST_KINDS.has(kind)) {
    return result("high", false, ["unknown_request_kind"], false);
  }

  if (kind !== "command") {
    return result("medium", false, ["non_command_kind"], false);
  }

  const danger = detectDangerousFeatures(rawHaystack);
  if (danger.length > 0) {
    return result("high", false, danger, false);
  }

  const tokenized = tokenizeCommand(prompt);
  if (!tokenized.ok) {
    return result("high", false, [tokenized.code], false);
  }

  const hardReject = detectHardReject(rawPrompt, rawHaystack, tokenized.args);
  if (hardReject) {
    return result("high", false, [hardReject], false);
  }

  if (isWhitelistedCommand(tokenized.args)) {
    return result("low", true, ["whitelisted_read_only"], false);
  }

  const destructive = classifyDestructive(haystack);
  if (destructive) {
    return result(destructive.risk, false, [destructive.code], false);
  }

  return result("medium", false, ["not_whitelisted"], false);
}
