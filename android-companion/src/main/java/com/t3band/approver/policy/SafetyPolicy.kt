package com.t3band.approver.policy

import org.json.JSONObject

/**
 * Fail-closed approval policy, ported line-for-line from shared/safety.mjs.
 *
 * The wrist is a notification surface, not a second full T3 client. Only an
 * explicitly allow-listed read-only command may be approved from the band.
 * Everything else is viewable (and usually rejectable) on the band, but the
 * approval decision must happen on the phone/desktop T3 client.
 */
object SafetyPolicy {
    const val MAX_SUMMARY_LEN = 180

    data class Assessment(
        val risk: String,
        val allowWatchApprove: Boolean,
        val blocked: Boolean,
        val riskNote: String,
        val reasons: List<String>,
        val truncated: Boolean,
    )

    data class TokenizeResult(
        val ok: Boolean,
        val args: List<String> = emptyList(),
        val code: String? = null,
    )

    private val KNOWN_REQUEST_KINDS = setOf(
        "command",
        "file-change",
        "file-read",
        "permission",
        "mcp-elicitation",
        "user_input",
        "user-input",
        "approval",
    )

    private val REASON_NOTES = mapOf(
        "user_only" to "仅限手机确认",
        "detail_not_ready" to "审批详情未就绪",
        "summary_truncated" to "摘要已截断",
        "file_change" to "文件变更需手机审核",
        "unknown_request_kind" to "未知请求类型",
        "shell_metachar" to "包含 shell 元字符",
        "encoded_command" to "包含编码/动态执行特征",
        "privilege_escalation" to "包含提权特征",
        "sensitive_path" to "涉及敏感路径或凭据",
        "unclosed_quote" to "命令引号未闭合",
        "empty_command" to "空命令",
        "not_whitelisted" to "未命中只读白名单",
        "destructive_command" to "高危破坏性命令",
        "whitelisted_read_only" to "只读白名单命令",
        "non_command_kind" to "非只读命令需手机处理",
        "unsafe_character" to "包含控制符或特殊展开字符",
        "path_command" to "禁止使用带路径前缀的可执行文件",
    )

    // JavaScript's \s is Unicode-aware. Java's default \s is ASCII-only, so the
    // exact JS whitespace set is spelled out for every rule that needs it.
    private const val WS =
        "\\t\\n\\x0B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"
    private const val WS_CLASS = "[$WS]"

    private val SHELL_METACHAR_RE = Regex("[;|&<>`\\$]|[\\r\\n\\t]")

    private val CONTROL_CHAR_RE = Regex("[\\u0000-\\u001F\\u007F-\\u009F]")
    private val BIDI_CONTROL_RE = Regex("[\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]")
    private val SHELL_SPECIAL_RE = Regex("[(){}%*?~]")

    private data class CodeRule(val regex: Regex, val code: String)
    private data class RiskRule(val regex: Regex, val risk: String, val code: String)

    private val ENCODED_OR_DYNAMIC_RULES = listOf(
        CodeRule(Regex("(?:^|$WS_CLASS)-enc(?:odedcommand)?(?=$WS_CLASS|=|\\z)", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\bbase64\\b", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\beval\\b", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\b(?:bash|sh|zsh|fish)$WS_CLASS+-c\\b", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\b(?:pwsh|powershell)(?:\\.exe)?$WS_CLASS+(?:-c|-command)\\b", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\bpython(?:3)?(?:\\.exe)?$WS_CLASS+-c\\b", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\bnode(?:\\.exe)?$WS_CLASS+-e\\b", RegexOption.IGNORE_CASE), "encoded_command"),
        CodeRule(Regex("\\bperl(?:\\.exe)?$WS_CLASS+-e\\b", RegexOption.IGNORE_CASE), "encoded_command"),
    )

    private val PRIVILEGE_RULES = listOf(
        CodeRule(Regex("\\bsudo\\b", RegexOption.IGNORE_CASE), "privilege_escalation"),
        CodeRule(Regex("\\bsu$WS_CLASS+", RegexOption.IGNORE_CASE), "privilege_escalation"),
        CodeRule(Regex("\\bdoas\\b", RegexOption.IGNORE_CASE), "privilege_escalation"),
        CodeRule(Regex("\\bpkexec\\b", RegexOption.IGNORE_CASE), "privilege_escalation"),
        CodeRule(Regex("\\brunas\\b", RegexOption.IGNORE_CASE), "privilege_escalation"),
        CodeRule(Regex("\\bStart-Process\\b", RegexOption.IGNORE_CASE), "privilege_escalation"),
    )

    // Any ordinary file whose *suffix* is sensitive must block, regardless of
    // the letters that precede the dot (`git diff sample.key` must not slip
    // through a `\b`-style boundary). Credential words keep a word-ish boundary
    // so `app-credentials.json` matches while `tokenizer` does not.
    private val SENSITIVE_PATH_RE = Regex(
        "(?:^|[^\\w.-])[^$WS\"'`]*\\.(?:env|npmrc|pypirc|netrc|pem|key|p12|pfx|jks|keystore)(?:\\.[^$WS\"'`]*)?(?=\\z|[^\\w.-])" +
            "|(?:^|[^\\w.-])(?:id_rsa|id_ed25519)(?=\\z|[^a-z0-9])" +
            "|(?:^|[^a-z0-9])(?:credentials|secrets?|tokens?|passwords?|cookies?)(?=\\z|[^a-z0-9])",
        RegexOption.IGNORE_CASE,
    )

    private val DESTRUCTIVE_RULES = listOf(
        RiskRule(
            Regex("\\brm\\b(?=[^\\n]*(?:--recursive|-[a-z]*r))(?=[^\\n]*(?:--force|-[a-z]*f))", RegexOption.IGNORE_CASE),
            "high",
            "destructive_command",
        ),
        RiskRule(
            Regex("\\b(?:Remove-Item|del|rmdir|rd)\\b[^\\n]*(?:-Recurse|-Force|/s|/q)", RegexOption.IGNORE_CASE),
            "high",
            "destructive_command",
        ),
        RiskRule(
            Regex("\\bgit\\b[^\\n]*\\bpush\\b[^\\n]*(?:--force\\b|-f\\b|--delete\\b|\\+[\\w./-]+|:[\\w./-]+)", RegexOption.IGNORE_CASE),
            "high",
            "destructive_command",
        ),
        RiskRule(Regex("\\bgit$WS_CLASS+reset$WS_CLASS+--hard\\b", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(Regex("\\bgit$WS_CLASS+clean$WS_CLASS+-[a-z]*f", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(Regex("\\bterraform\\b[^\\n]*\\bdestroy\\b", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(Regex("\\bkubectl\\b[^\\n]*\\bdelete\\b", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(Regex("\\breg(?:\\.exe)?\\b[^\\n]*\\bdelete\\b", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(Regex("\\bFormat-Volume\\b", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(
            Regex("\\bgit$WS_CLASS+branch\\b[^\\n]*(?:-[dDmMf]\\b|--delete\\b|--move\\b|--force\\b)", RegexOption.IGNORE_CASE),
            "high",
            "destructive_command",
        ),
        RiskRule(
            Regex("\\b(?:drop$WS_CLASS+table|drop$WS_CLASS+database|truncate$WS_CLASS+table|delete$WS_CLASS+from$WS_CLASS+\\w+)", RegexOption.IGNORE_CASE),
            "high",
            "destructive_command",
        ),
        RiskRule(
            Regex("\\b(?:chmod$WS_CLASS+-R|chmod$WS_CLASS+(?:0?777|777)|chown$WS_CLASS+-R|mkfs|dd$WS_CLASS+if=|format$WS_CLASS+[a-z]:|diskpart)\\b", RegexOption.IGNORE_CASE),
            "high",
            "destructive_command",
        ),
        RiskRule(Regex("\\bfind\\b[^\\n]*$WS_CLASS-delete\\b", RegexOption.IGNORE_CASE), "high", "destructive_command"),
        RiskRule(
            Regex("\\bgit$WS_CLASS+(?:push|merge|rebase|checkout$WS_CLASS+-f)\\b", RegexOption.IGNORE_CASE),
            "medium",
            "destructive_command",
        ),
        RiskRule(
            Regex("\\b(?:npm|pnpm|yarn|pip|cargo)$WS_CLASS+(?:publish|install|add|uninstall)\\b", RegexOption.IGNORE_CASE),
            "medium",
            "destructive_command",
        ),
        RiskRule(
            Regex("\\bdocker$WS_CLASS+(?:rm|rmi|system$WS_CLASS+prune)\\b", RegexOption.IGNORE_CASE),
            "medium",
            "destructive_command",
        ),
    )

    private fun normalizeKind(value: String?): String = (value ?: "").trim().lowercase()

    private fun normalizeRisk(value: String?): String {
        val text = value ?: return "low"
        return if (text == "high" || text == "medium") text else "low"
    }

    private fun normalizeText(value: String?): String =
        (value ?: "").replace(Regex("[$WS]+"), " ").trim()

    private fun result(
        risk: String,
        allowWatchApprove: Boolean,
        reasons: List<String>,
        truncated: Boolean,
    ): Assessment {
        val first = reasons.firstOrNull()
            ?: if (allowWatchApprove) "whitelisted_read_only" else "not_whitelisted"
        return Assessment(
            risk = normalizeRisk(risk),
            allowWatchApprove = allowWatchApprove,
            blocked = !allowWatchApprove,
            riskNote = REASON_NOTES[first] ?: REASON_NOTES.getValue("not_whitelisted"),
            reasons = reasons,
            truncated = truncated,
        )
    }

    private fun stringValue(source: JSONObject, key: String): String? {
        if (!source.has(key) || source.isNull(key)) return null
        return source.get(key).toString()
    }

    private fun firstString(source: JSONObject, first: String, second: String): String? =
        stringValue(source, first) ?: stringValue(source, second)

    private fun strictBoolean(source: JSONObject, key: String, expected: Boolean): Boolean =
        (source.opt(key) as? Boolean) == expected

    /**
     * Tokenize a single shell-like command without executing it.
     */
    fun tokenizeCommand(input: String?): TokenizeResult {
        val text = (input ?: "").trim()
        if (text.isEmpty()) return TokenizeResult(false, code = "empty_command")

        val args = mutableListOf<String>()
        val current = StringBuilder()
        var quote: Char? = null
        var hasToken = false
        var index = 0
        while (index < text.length) {
            val ch = text[index]
            if (quote != null) {
                if (ch == quote) {
                    quote = null
                } else if (ch == '\\' && quote == '"' && index + 1 < text.length) {
                    current.append(text[index + 1])
                    index += 1
                } else {
                    current.append(ch)
                }
                index += 1
                continue
            }

            if (ch == '\'' || ch == '"') {
                quote = ch
                hasToken = true
            } else if (isJsWhitespace(ch)) {
                if (hasToken) {
                    args.add(current.toString())
                    current.setLength(0)
                    hasToken = false
                }
            } else {
                current.append(ch)
                hasToken = true
            }
            index += 1
        }

        if (quote != null) return TokenizeResult(false, code = "unclosed_quote")
        if (hasToken) args.add(current.toString())
        if (args.isEmpty()) return TokenizeResult(false, code = "empty_command")
        return TokenizeResult(true, args = args)
    }

    private fun isJsWhitespace(ch: Char): Boolean = when (ch) {
        '\t', '\n', '\u000B', '\u000C', '\r', ' ',
        '\u00A0', '\u1680', '\u2028', '\u2029', '\u202F', '\u205F', '\u3000', '\uFEFF',
        -> true
        else -> ch in '\u2000'..'\u200A'
    }

    private fun programName(raw: String?): String {
        val value = (raw ?: "").replace('\\', '/')
        val base = value.substring(value.lastIndexOf('/') + 1).lowercase()
        return base.replace(Regex("\\.(?:exe|cmd|bat)\\z", RegexOption.IGNORE_CASE), "")
    }

    private val GIT_STATUS_FLAGS = setOf(
        "-s", "--short", "-b", "--branch", "--porcelain",
        "-u", "--untracked-files", "--ignored",
    )
    private val GIT_DIFF_FLAGS = setOf(
        "--stat", "--name-only", "--name-status", "--cached",
        "--staged", "--shortstat", "--numstat",
    )
    private val GIT_LOG_FLAGS = setOf("--oneline", "--stat", "--graph", "--decorate")
    private val GIT_BRANCH_FLAGS = setOf(
        "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv",
        "--show-current", "--merged", "--no-merged",
    )
    private val GIT_SHOW_FLAGS = setOf("--stat", "--name-only", "--name-status", "--oneline")
    private val GIT_REV_PARSE_FLAGS = setOf(
        "--abbrev-ref", "--short", "--show-toplevel", "--is-inside-work-tree", "HEAD",
    )
    private val LS_FLAGS = setOf("-l", "-a", "-la", "-al", "-h")
    private val DIGITS_RE = Regex("^\\d+\\z")
    private val SHORT_COUNT_RE = Regex("^-\\d+\\z")
    private val MAX_COUNT_RE = Regex("^--max-count=\\d+\\z")

    private fun isSafePathToken(token: String): Boolean {
        if (token.isEmpty()) return false
        if (token.startsWith("-")) return false
        return !SENSITIVE_PATH_RE.containsMatchIn(token)
    }

    private fun gitStatusAllowed(args: List<String>): Boolean {
        for (arg in args) {
            if (arg in GIT_STATUS_FLAGS) continue
            if (!arg.startsWith("-") && isSafePathToken(arg)) continue
            return false
        }
        return true
    }

    private fun gitDiffAllowed(args: List<String>): Boolean {
        for (arg in args) {
            if (arg in GIT_DIFF_FLAGS) continue
            if (!arg.startsWith("-") && isSafePathToken(arg)) continue
            return false
        }
        return true
    }

    private fun gitLogAllowed(args: List<String>): Boolean {
        var index = 0
        while (index < args.size) {
            val arg = args[index]
            if (arg == "-n") {
                if (index + 1 >= args.size || !DIGITS_RE.matches(args[index + 1])) return false
                index += 2
                continue
            }
            if (SHORT_COUNT_RE.matches(arg) || MAX_COUNT_RE.matches(arg)) {
                index += 1
                continue
            }
            if (arg in GIT_LOG_FLAGS) {
                index += 1
                continue
            }
            if (!arg.startsWith("-") && isSafePathToken(arg)) {
                index += 1
                continue
            }
            return false
        }
        return true
    }

    private fun gitBranchAllowed(args: List<String>): Boolean =
        // `git branch review-demo` creates a branch. Positional args are never allowed.
        args.all { it in GIT_BRANCH_FLAGS }

    private fun gitShowAllowed(args: List<String>): Boolean {
        var refs = 0
        for (arg in args) {
            if (arg in GIT_SHOW_FLAGS) continue
            if (arg.startsWith("-")) return false
            if (!isSafePathToken(arg)) return false
            refs += 1
            if (refs > 1) return false
        }
        return true
    }

    private fun gitRevParseAllowed(args: List<String>): Boolean =
        args.isNotEmpty() && args.all { it in GIT_REV_PARSE_FLAGS }

    private fun ghAllowed(rest: List<String>): Boolean {
        if (rest.size == 1 && rest[0] == "status") return true
        if (rest.firstOrNull() != "run") return false
        if (rest.getOrNull(1) == "list") {
            var index = 2
            while (index < rest.size) {
                val arg = rest[index]
                if ((arg == "--limit" || arg == "-L") &&
                    index + 1 < rest.size && DIGITS_RE.matches(rest[index + 1])
                ) {
                    index += 2
                    continue
                }
                return false
            }
            return true
        }
        if (rest.getOrNull(1) == "view") {
            return rest.size == 3 && DIGITS_RE.matches(rest[2])
        }
        return false
    }

    private fun lsAllowed(args: List<String>): Boolean {
        for (arg in args) {
            if (arg in LS_FLAGS) continue
            if (!arg.startsWith("-") && isSafePathToken(arg)) continue
            return false
        }
        return true
    }

    private fun isWhitelistedCommand(args: List<String>): Boolean {
        if (args.isEmpty()) return false
        val rawProgram = args[0]
        if (rawProgram.contains('/') || rawProgram.contains('\\')) return false
        val program = programName(rawProgram)
        val rest = args.drop(1)

        if (program == "git") {
            val sub = (rest.firstOrNull() ?: "").lowercase()
            val subArgs = rest.drop(1)
            return when (sub) {
                "status" -> gitStatusAllowed(subArgs)
                "diff" -> gitDiffAllowed(subArgs)
                "log" -> gitLogAllowed(subArgs)
                "branch" -> gitBranchAllowed(subArgs)
                "show" -> gitShowAllowed(subArgs)
                "rev-parse" -> gitRevParseAllowed(subArgs)
                "remote" -> subArgs.isEmpty() ||
                    (subArgs.size == 1 && Regex("^(?:-v|--verbose)\\z", RegexOption.IGNORE_CASE).matches(subArgs[0]))
                else -> false
            }
        }

        if (program == "node") {
            return rest.size == 1 && (rest[0] == "-v" || rest[0] == "--version")
        }

        if (program == "gh") return ghAllowed(rest)
        if (program == "pwd" || program == "whoami") return rest.isEmpty()
        if (program == "ls" || program == "dir") return lsAllowed(rest)
        return false
    }

    private fun detectHardReject(rawPrompt: String, rawHaystack: String, args: List<String>): String? {
        if (CONTROL_CHAR_RE.containsMatchIn(rawHaystack) || BIDI_CONTROL_RE.containsMatchIn(rawHaystack)) {
            return "unsafe_character"
        }
        if (SHELL_SPECIAL_RE.containsMatchIn(rawPrompt)) return "unsafe_character"
        // A backslash escape means the policy tokenizer and the real shell can
        // disagree about where a token ends, so fail closed instead of guessing.
        if (rawPrompt.contains('\\')) return "unsafe_character"
        val program = args.firstOrNull() ?: ""
        if (program.contains('/') || program.contains('\\')) return "path_command"
        return null
    }

    private fun detectDangerousFeatures(haystack: String): List<String> {
        val codes = mutableListOf<String>()
        if (SHELL_METACHAR_RE.containsMatchIn(haystack)) codes.add("shell_metachar")
        for (rule in ENCODED_OR_DYNAMIC_RULES) {
            if (rule.regex.containsMatchIn(haystack)) {
                codes.add(rule.code)
                break
            }
        }
        for (rule in PRIVILEGE_RULES) {
            if (rule.regex.containsMatchIn(haystack)) {
                codes.add(rule.code)
                break
            }
        }
        if (SENSITIVE_PATH_RE.containsMatchIn(haystack)) codes.add("sensitive_path")
        return codes
    }

    private fun classifyDestructive(haystack: String): RiskRule? =
        DESTRUCTIVE_RULES.firstOrNull { it.regex.containsMatchIn(haystack) }

    /**
     * Evaluate risk and whether the wrist may approve the request.
     */
    fun assess(request: JSONObject?): Assessment {
        val req = request ?: JSONObject()
        val kind = normalizeKind(firstString(req, "requestKind", "k"))
        val rawPrompt = firstString(req, "prompt", "p") ?: ""
        val rawReason = firstString(req, "reason", "r") ?: ""
        val prompt = normalizeText(rawPrompt)
        val reason = normalizeText(rawReason)
        val haystack = "$prompt $reason"
        val rawHaystack = "$rawPrompt $rawReason"
        val truncated = strictBoolean(req, "truncated", true) ||
            strictBoolean(req, "trunc", true) ||
            prompt.length > MAX_SUMMARY_LEN

        if (strictBoolean(req, "userOnly", true)) {
            return result("high", false, listOf("user_only"), truncated)
        }

        if (strictBoolean(req, "detailReady", false)) {
            return result("high", false, listOf("detail_not_ready"), truncated)
        }

        if (truncated) {
            return result("high", false, listOf("summary_truncated"), true)
        }

        if (kind == "file-change") {
            return result("high", false, listOf("file_change"), false)
        }

        if (kind !in KNOWN_REQUEST_KINDS) {
            return result("high", false, listOf("unknown_request_kind"), false)
        }

        if (kind != "command") {
            return result("medium", false, listOf("non_command_kind"), false)
        }

        val danger = detectDangerousFeatures(rawHaystack)
        if (danger.isNotEmpty()) {
            return result("high", false, danger, false)
        }

        val tokenized = tokenizeCommand(prompt)
        if (!tokenized.ok) {
            return result("high", false, listOf(tokenized.code ?: "empty_command"), false)
        }

        val hardReject = detectHardReject(rawPrompt, rawHaystack, tokenized.args)
        if (hardReject != null) {
            return result("high", false, listOf(hardReject), false)
        }

        if (isWhitelistedCommand(tokenized.args)) {
            return result("low", true, listOf("whitelisted_read_only"), false)
        }

        val destructive = classifyDestructive(haystack)
        if (destructive != null) {
            return result(destructive.risk, false, listOf(destructive.code), false)
        }

        return result("medium", false, listOf("not_whitelisted"), false)
    }
}
