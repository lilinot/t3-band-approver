/**
 * Risk classifier for T3 Code approval requests shown on Xiaomi Smart Band 10 Pro.
 *
 * Small screens (336x480) cannot show full diffs or long scripts, so high-risk
 * actions are flagged and optionally locked out from one-tap wrist approval.
 */

const HIGH_RISK_PATTERNS = [
  { re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--force)\b/i, note: "强制删除文件" },
  { re: /\b(Remove-Item|del|rmdir|rd)\b.*(-Recurse|-Force|\/s|\/q)/i, note: "递归/强制删除" },
  { re: /\bgit\s+push\b.*(--force|-f\b|--delete)/i, note: "强制推送/删远端分支" },
  { re: /\bgit\s+reset\s+--hard\b/i, note: "硬重置丢弃更改" },
  { re: /\bgit\s+clean\s+-[a-zA-Z]*f/i, note: "强制清理未跟踪文件" },
  { re: /\b(drop\s+table|drop\s+database|truncate\s+table|delete\s+from\s+\w+\s*;?\s*$)/i, note: "破坏性数据库操作" },
  { re: /\b(sudo|su\s+-|chmod\s+777|chown\s+-R|mkfs|dd\s+if=|format\s+[a-z]:|diskpart)\b/i, note: "高权限/磁盘命令" },
  { re: /\bFormat-Volume\b|\breg(?:\.exe)?\s+delete\b/i, note: "格式化卷或删除注册表项" },
  { re: /\bkubectl(?:\.exe)?(?:[ \t]+--?[\w-]+(?:=[^\s|;&]+|[ \t]+[^\s|;&-][^\s|;&]*)?)*[ \t]+(?:apply|delete)(?=\s|$|[|;&])/i, note: "变更 Kubernetes 集群" },
  { re: /\bterraform(?:\.exe)?(?:[ \t]+-chdir=(?:"[^"\r\n]+"|'[^'\r\n]+'|\S+))?[ \t]+(?:destroy\b|apply\b[^\r\n|;&]*[ \t]-destroy\b)/i, note: "销毁 Terraform 资源" },
  { re: /\b(curl|wget|irm|iwr|Invoke-WebRequest|Invoke-RestMethod)(?:\.exe)?\b[^\r\n;]*\|\s*(?:&\s*)?(?:[^\s|;&]*[\\/])?(?:sh|bash|zsh|fish|pwsh|powershell|iex|Invoke-Expression)(?:\.exe)?(?=[\s"'|;&)]|$)/i, note: "管道执行远端脚本" },
  { re: /\b(?:iex|Invoke-Expression)\s*\(\s*(?:irm|iwr|Invoke-WebRequest|Invoke-RestMethod)\b/i, note: "执行远端脚本" },
  { re: /\b(?:ssh-keygen|ssh-copy-id)(?:\.exe)?(?=\s|$)/i, note: "操作 SSH 密钥" },
  { re: /(id_rsa|id_ed25519|credentials|secrets?\.(json|ya?ml)|authorized_keys)/i, note: "涉及密钥或凭据文件" },
  { re: /(?:^|[\s\\/"'`=])(?:\.ssh[\\/]config|\.kube[\\/]config|id_(?:ecdsa|dsa)(?:_sk)?|\.env(?:\.[\w.-]+)?|\.npmrc|\.netrc|\.pypirc|\.token|(?:access|auth|refresh)[_-]token|(?:(?:access|auth|refresh)[_-])?tokens?\.(?:txt|json|ya?ml))(?=$|[\s\\/"'`|;&)])/i, note: "涉及密钥或凭据文件" },
];

const MEDIUM_RISK_PATTERNS = [
  { re: /\bgit\s+(push|merge|rebase|checkout\s+-f)\b/i, note: "Git 变更操作" },
  { re: /\b(npm|pnpm|yarn|pip|cargo)\s+(publish|install|add|uninstall)\b/i, note: "包管理变更" },
  { re: /\bdocker\s+(rm|rmi|system\s+prune)\b/i, note: "容器/集群变更" },
];

/**
 * Evaluate risk level and whether wrist approval should be blocked.
 * @param {object} req
 * @param {string} [req.requestKind]
 * @param {string} [req.prompt]
 * @param {string} [req.reason]
 * @param {boolean} [req.userOnly]
 * @param {object} [req.pushHooks]
 * @param {{ blockHighRiskOnWatch?: boolean }} [policy]
 * @returns {{ risk: "low"|"medium"|"high", riskNote: string, blocked: boolean }}
 */
export function assessApprovalRisk(req, policy = {}) {
  const blockHighRiskOnWatch = policy.blockHighRiskOnWatch !== false;

  if (req?.userOnly) {
    return {
      risk: "high",
      riskNote: "仅限手机/电脑确认",
      blocked: true,
    };
  }

  if (req?.pushHooks) {
    return {
      risk: "high",
      riskNote: "推送含 Git Hook",
      blocked: blockHighRiskOnWatch,
    };
  }

  const haystack = `${req?.prompt || ""}\n${req?.reason || ""}`;

  for (const rule of HIGH_RISK_PATTERNS) {
    if (rule.re.test(haystack)) {
      return {
        risk: "high",
        riskNote: rule.note,
        blocked: blockHighRiskOnWatch,
      };
    }
  }

  for (const rule of MEDIUM_RISK_PATTERNS) {
    if (rule.re.test(haystack)) {
      return {
        risk: "medium",
        riskNote: rule.note,
        blocked: false,
      };
    }
  }

  if (req?.requestKind === "command" || req?.requestKind === "file-change") {
    return {
      risk: "medium",
      riskNote: req.requestKind === "command" ? "执行终端命令" : "修改本地文件",
      blocked: false,
    };
  }

  return {
    risk: "low",
    riskNote: "",
    blocked: false,
  };
}
