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
};

const SHELL_METACHAR_RE = /[;|&<>`]|\$\(|[\r\n\t]/;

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

const SENSITIVE_PATH_RE =
  /(?:^|[^a-z0-9])(?:\.env(?:\.[\w.-]+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|\.pem|\.key|\.p12|\.jks|credentials|secrets?|tokens?|passwords?|cookies?)(?=$|[^a-z0-9])/i;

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

function hasUnsafeGitOutputFlag(args) {
  return args.some((arg) => /^--output(?:=|$)/i.test(arg));
}

function isWhitelistedCommand(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  const program = programName(args[0]);
  const rest = args.slice(1);

  if (program === "git") {
    const sub = String(rest[0] || "").toLowerCase();
    const subArgs = rest.slice(1);
    if (["status", "diff", "log", "show", "rev-parse"].includes(sub)) {
      return !hasUnsafeGitOutputFlag(subArgs);
    }
    if (sub === "branch") {
      const destructive = subArgs.some(
        (arg) =>
          /^-[a-zA-Z]*[dDmMf][a-zA-Z]*$/.test(arg) ||
          /^--(?:delete|move|force)$/i.test(arg),
      );
      return !destructive && !hasUnsafeGitOutputFlag(subArgs);
    }
    if (sub === "remote") {
      return subArgs.length === 1 && /^(?:-v|--verbose)$/i.test(subArgs[0]);
    }
    return false;
  }

  if (program === "node") {
    return (
      (rest[0] === "--test") ||
      (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--version"))
    );
  }

  if (program === "npm") {
    return (
      (rest.length === 1 && rest[0] === "test") ||
      (rest.length === 2 && rest[0] === "run" && rest[1] === "test")
    );
  }

  if (program === "pnpm") return rest.length === 1 && rest[0] === "test";
  if (program === "pytest") return true;
  if (program === "cargo") return rest.length >= 1 && (rest[0] === "test" || rest[0] === "check");
  if (program === "go") return rest.length >= 1 && rest[0] === "test";

  if (program === "gh") {
    if (rest.length === 1 && rest[0] === "status") return true;
    if (rest.length >= 2 && rest[0] === "run" && (rest[1] === "list" || rest[1] === "view")) {
      return true;
    }
    return false;
  }

  if (["ls", "dir", "pwd", "whoami", "echo"].includes(program)) return true;
  return false;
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

  if (isWhitelistedCommand(tokenized.args)) {
    return result("low", true, ["whitelisted_read_only"], false);
  }

  const destructive = classifyDestructive(haystack);
  if (destructive) {
    return result(destructive.risk, false, [destructive.code], false);
  }

  return result("medium", false, ["not_whitelisted"], false);
}
