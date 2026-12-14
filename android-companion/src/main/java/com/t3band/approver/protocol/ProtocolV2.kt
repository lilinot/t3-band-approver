package com.t3band.approver.protocol

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Protocol V2 single source of truth, ported line-for-line from
 * shared/protocol.mjs.
 *
 * The watch only ever sends `sync`, `page`, `ping` and `decide`. Decisions are
 * exactly `accept` / `decline`, carry an immutable item revision and a unique
 * operation id, and state packets stay inside a 1500-byte UTF-8 budget.
 */
object ProtocolV2 {
    const val PROTOCOL_VERSION = 2
    const val WATCH_APP_PACKAGE = "com.t3band.approver"

    const val MAX_STATE_BYTES = 1500
    const val MAX_TITLE_LEN = 28
    const val MAX_SUMMARY_LEN = 180
    const val MAX_REASON_LEN = 80
    const val MAX_ID_BYTES = 24
    const val MAX_KIND_LEN = 24
    const val MAX_PAGE_SIZE = 8
    const val DEFAULT_PAGE_SIZE = 3

    val VALID_WATCH_DECISIONS: List<String> = listOf("accept", "decline")
    val ACK_STATUSES: List<String> = listOf(
        "applied",
        "already_resolved",
        "expired",
        "rejected",
        "failed",
    )

    private const val MAX_SAFE_INTEGER = 9007199254740991L

    // JavaScript's \s is Unicode-aware; Java's default \s is ASCII-only.
    private const val JS_WS =
        "\\t\\n\\x0B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"
    private val WS_RUN = Regex("[$JS_WS]+")

    data class TruncateInfo(val text: String, val truncated: Boolean)

    data class WatchMessage(
        val ok: Boolean,
        val error: String? = null,
        val type: String? = null,
        val page: Int? = null,
        val n: Double? = null,
        val requestId: String? = null,
        val threadId: String? = null,
        val rev: String? = null,
        val decision: String? = null,
        val opId: String? = null,
    )

    // ---------------------------------------------------------------------
    // UTF-8 + FNV-1a 64-bit
    // ---------------------------------------------------------------------

    /** UTF-8 bytes with lone surrogates replaced by U+FFFD, exactly like the JS port. */
    fun utf8Bytes(value: String?): ByteArray {
        val text = value ?: ""
        val out = ByteArrayOutputStream(text.length + 8)
        var index = 0
        while (index < text.length) {
            var code = text[index].code
            if (code in 0xD800..0xDBFF && index + 1 < text.length) {
                val next = text[index + 1].code
                if (next in 0xDC00..0xDFFF) {
                    code = 0x10000 + ((code - 0xD800) shl 10) + (next - 0xDC00)
                    index += 1
                } else {
                    code = 0xFFFD
                }
            } else if (code in 0xDC00..0xDFFF) {
                code = 0xFFFD
            }

            when {
                code < 0x80 -> out.write(code)
                code < 0x800 -> {
                    out.write(0xC0 or (code shr 6))
                    out.write(0x80 or (code and 0x3F))
                }
                code < 0x10000 -> {
                    out.write(0xE0 or (code shr 12))
                    out.write(0x80 or ((code shr 6) and 0x3F))
                    out.write(0x80 or (code and 0x3F))
                }
                else -> {
                    out.write(0xF0 or (code shr 18))
                    out.write(0x80 or ((code shr 12) and 0x3F))
                    out.write(0x80 or ((code shr 6) and 0x3F))
                    out.write(0x80 or (code and 0x3F))
                }
            }
            index += 1
        }
        return out.toByteArray()
    }

    fun utf8Length(value: String?): Int = utf8Bytes(value).size

    /** FNV-1a 64-bit over UTF-8 bytes, rendered as 16 lowercase hex digits. */
    fun fnv1a64Hex(value: String?): String {
        var hash = 0xCBF29CE484222325uL
        for (byte in utf8Bytes(value)) {
            hash = hash xor (byte.toInt() and 0xFF).toULong()
            hash *= 0x100000001B3uL
        }
        return hash.toString(16).padStart(16, '0')
    }

    // ---------------------------------------------------------------------
    // JS-compatible coercions
    // ---------------------------------------------------------------------

    private fun jsNumber(value: Any?): Double = when (value) {
        null, JSONObject.NULL -> 0.0
        is Boolean -> if (value) 1.0 else 0.0
        is Number -> value.toDouble()
        is String -> parseJsNumber(value)
        else -> Double.NaN
    }

    private fun parseJsNumber(raw: String): Double {
        val text = raw.trim()
        if (text.isEmpty()) return 0.0
        if (text == "Infinity" || text == "+Infinity") return Double.POSITIVE_INFINITY
        if (text == "-Infinity") return Double.NEGATIVE_INFINITY
        val lower = text.lowercase()
        if (lower.startsWith("0x")) {
            return try {
                lower.substring(2).toLong(16).toDouble()
            } catch (_: Exception) {
                Double.NaN
            }
        }
        if (lower.startsWith("0b")) {
            return try {
                lower.substring(2).toLong(2).toDouble()
            } catch (_: Exception) {
                Double.NaN
            }
        }
        if (lower.startsWith("0o")) {
            return try {
                lower.substring(2).toLong(8).toDouble()
            } catch (_: Exception) {
                Double.NaN
            }
        }
        return text.toDoubleOrNull() ?: Double.NaN
    }

    private fun normalizeRisk(value: Any?): String {
        val text = (if (value is String) value else value?.toString()) ?: return "low"
        return if (text == "high" || text == "medium") text else "low"
    }

    private fun normalizeBool(value: Any?): Boolean = when (value) {
        is Boolean -> value
        is Number -> value.toDouble() == 1.0
        is String -> value == "1"
        else -> false
    }

    private fun normalizeTimestamp(value: Any?): Long {
        val num = jsNumber(value)
        if (!num.isFinite() || num <= 0.0) return 0L
        return num.toLong()
    }

    private fun normalizeInt(value: Any?, fallback: Int, min: Int, max: Int): Int {
        val num = jsNumber(value)
        if (!num.isFinite()) return fallback
        return num.toLong().coerceIn(min.toLong(), max.toLong()).toInt()
    }

    private fun normalizeIntLong(value: Any?, fallback: Long, min: Long, max: Long): Long {
        val num = jsNumber(value)
        if (!num.isFinite()) return fallback
        return num.toLong().coerceIn(min, max)
    }

    private fun jsString(value: Any?): String = when (value) {
        null, JSONObject.NULL -> ""
        is String -> value
        is Boolean -> if (value) "true" else "false"
        is Number -> numberToString(value)
        else -> value.toString()
    }

    private fun numberToString(value: Number): String {
        if (value is Int || value is Long || value is Short || value is Byte) return value.toString()
        val num = value.toDouble()
        if (num.isNaN()) return "NaN"
        if (num.isInfinite()) return if (num > 0) "Infinity" else "-Infinity"
        if (num == Math.floor(num) && Math.abs(num) < 1e21) return num.toLong().toString()
        return num.toString()
    }

    private fun jsTruthy(value: Any?): Boolean = when (value) {
        null, JSONObject.NULL -> false
        is Boolean -> value
        is Number -> {
            val num = value.toDouble()
            num != 0.0 && !num.isNaN()
        }
        is String -> value.isNotEmpty()
        else -> true
    }

    private fun rawValue(source: JSONObject, key: String): Any? {
        if (!source.has(key)) return null
        val value = source.get(key)
        return if (value === JSONObject.NULL) null else value
    }

    private fun firstNonNull(source: JSONObject, vararg keys: String): Any? {
        for (key in keys) {
            val value = rawValue(source, key)
            if (value != null) return value
        }
        return null
    }

    private fun allowWatchApproveValue(source: JSONObject): Any? {
        val explicit = rawValue(source, "allowWatchApprove")
        if (explicit != null) return explicit
        // JS: `source.allowWatchApprove ?? !source.blocked`
        return !jsTruthy(rawValue(source, "blocked"))
    }

    private fun isHighSurrogate(code: Int): Boolean = code in 0xD800..0xDBFF

    // ---------------------------------------------------------------------
    // Text helpers
    // ---------------------------------------------------------------------

    private fun normalizeText(value: String?): String =
        (value ?: "").replace(WS_RUN, " ").trim()

    fun truncateTextInfo(value: String?, maxLen: Int): TruncateInfo {
        if (value == null) return TruncateInfo("", false)
        val cleaned = normalizeText(value)
        if (maxLen <= 0) return TruncateInfo("", cleaned.isNotEmpty())
        if (cleaned.length <= maxLen) return TruncateInfo(cleaned, false)

        var cut = maxLen - 1
        if (cut > 0 && cut < cleaned.length && isHighSurrogate(cleaned[cut - 1].code)) {
            cut -= 1
        }
        return TruncateInfo(cleaned.substring(0, cut) + "\u2026", true)
    }

    fun truncateText(value: String?, maxLen: Int): String = truncateTextInfo(value, maxLen).text

    /**
     * Stable, replay-safe short key for an id/tid. Long values become a
     * bounded `~<23 hex>` key and are resolved back by recomputing the same
     * mapping for the current pending items.
     */
    fun compactKey(value: Any?, maxBytes: Int = MAX_ID_BYTES): String {
        val text = jsString(value)
        if (utf8Length(text) <= maxBytes) return text
        // JS `slice(0, n)` clamps to the string length; Kotlin `substring` does not.
        return "~" + fnv1a64Hex(text).take(maxOf(1, maxBytes - 1))
    }

    // ---------------------------------------------------------------------
    // Item revision + compaction
    // ---------------------------------------------------------------------

    /**
     * Immutable revision covering every field that changes the user-visible
     * meaning of an approval. A stale wrist decision is rejected by the bridge.
     */
    fun computeItemRevision(item: JSONObject?): String {
        val source = item ?: JSONObject()
        val fields = listOf(
            jsString(firstNonNull(source, "id", "requestId")),
            jsString(firstNonNull(source, "tid", "threadId")),
            jsString(firstNonNull(source, "requestKind", "k") ?: "permission"),
            jsString(firstNonNull(source, "prompt", "p")),
            jsString(firstNonNull(source, "reason", "r")),
            normalizeRisk(rawValue(source, "risk")),
            if (normalizeBool(allowWatchApproveValue(source))) "1" else "0",
            if (normalizeBool(firstNonNull(source, "truncated", "trunc"))) "1" else "0",
            normalizeTimestamp(firstNonNull(source, "ts", "createdAtMs")).toString(),
        )

        val canonical = StringBuilder()
        for (field in fields) {
            canonical.append(field.length).append(':').append(field).append('\u001F')
        }
        return fnv1a64Hex(canonical.toString())
    }

    fun watchActsFor(item: JSONObject?): List<String> {
        val source = item ?: JSONObject()
        if (rawValue(source, "userOnly") == true) return emptyList()
        if (rawValue(source, "allowWatchApprove") == true) return listOf("accept", "decline")
        return listOf("decline")
    }

    fun compactApprovalItem(item: JSONObject?): JSONObject {
        val source = item ?: JSONObject()
        val promptInfo = truncateTextInfo(
            jsString(firstNonNull(source, "prompt", "p") ?: "请求执行操作"),
            MAX_SUMMARY_LEN,
        )
        val title = truncateText(
            jsString(firstNonNull(source, "threadTitle", "title", "t") ?: "未命名线程"),
            MAX_TITLE_LEN,
        )
        val reason = truncateText(jsString(firstNonNull(source, "reason", "r")), MAX_REASON_LEN)
        val kind = truncateText(jsString(firstNonNull(source, "requestKind", "k") ?: "permission"), MAX_KIND_LEN)
        val risk = normalizeRisk(rawValue(source, "risk"))
        val truncated = promptInfo.truncated ||
            rawValue(source, "truncated") == true ||
            rawValue(source, "trunc") == true

        val compact = JSONObject()
        compact.put("id", compactKey(firstNonNull(source, "requestId", "id")))
        compact.put("tid", compactKey(firstNonNull(source, "threadId", "tid")))
        compact.put("rev", computeItemRevision(source))
        compact.put("k", kind)
        compact.put("title", title)
        compact.put("p", promptInfo.text)
        compact.put("trunc", truncated)
        compact.put("r", reason)
        compact.put("risk", risk)
        compact.put("riskNote", truncateText(jsString(rawValue(source, "riskNote")), 48))
        compact.put("acts", JSONArray(watchActsFor(source)))
        compact.put("ts", normalizeTimestamp(firstNonNull(source, "ts", "createdAtMs")))
        return compact
    }

    private fun copyObject(source: JSONObject): JSONObject {
        val copy = JSONObject()
        val keys = source.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            copy.put(key, source.get(key))
        }
        return copy
    }

    private fun withItems(base: JSONObject, items: List<JSONObject>): JSONObject {
        val packet = copyObject(base)
        val array = JSONArray()
        for (item in items) array.put(item)
        packet.put("items", array)
        return packet
    }

    private fun containsString(array: JSONArray, needle: String): Boolean {
        for (index in 0 until array.length()) {
            if (array.optString(index) == needle) return true
        }
        return false
    }

    private fun shrinkItem(item: JSONObject, level: Int): JSONObject {
        if (level <= 0) return item
        val next = copyObject(item)
        next.put("trunc", true)
        when {
            level == 1 -> {
                next.put("title", truncateText(next.optString("title"), 16))
                next.put("p", truncateText(next.optString("p"), 60))
                next.put("r", truncateText(next.optString("r"), 24))
                next.put("riskNote", truncateText(next.optString("riskNote"), 16))
            }
            level == 2 -> {
                next.put("title", "")
                next.put("p", truncateText(next.optString("p"), 20))
                next.put("r", "")
                next.put("riskNote", "")
            }
            else -> {
                next.put("title", "")
                next.put("p", "")
                next.put("r", "")
                next.put("riskNote", "")
            }
        }
        val acts = next.optJSONArray("acts")
        if (acts != null && containsString(acts, "accept")) {
            next.put("acts", JSONArray(listOf("decline")))
        }
        return next
    }

    private fun placeholderFor(item: JSONObject): JSONObject {
        val compact = compactApprovalItem(item)
        val placeholder = JSONObject()
        placeholder.put("id", compact.optString("id"))
        placeholder.put("tid", compact.optString("tid"))
        placeholder.put("rev", compact.optString("rev"))
        placeholder.put("k", compact.optString("k"))
        placeholder.put("title", "")
        placeholder.put("p", "")
        placeholder.put("trunc", true)
        placeholder.put("r", "")
        placeholder.put("risk", compact.optString("risk"))
        placeholder.put("riskNote", "")
        placeholder.put("acts", JSONArray())
        placeholder.put("ts", compact.optLong("ts"))
        return placeholder
    }

    // ---------------------------------------------------------------------
    // State / Ack / Pong builders
    // ---------------------------------------------------------------------

    /**
     * Build one phone -> band state page.
     *
     * Pagination is fixed by `pageSize`; every item in the requested page is
     * kept even when the byte budget is tight (details shrink instead). A
     * single oversized item becomes a visible placeholder, never an empty page.
     */
    fun buildStatePacket(
        online: Boolean = false,
        syncedAt: Any? = 0,
        seq: Any? = 0,
        items: List<JSONObject> = emptyList(),
        page: Any? = 1,
        pageSize: Any? = DEFAULT_PAGE_SIZE,
        maxBytes: Int = MAX_STATE_BYTES,
        env: String = "",
        err: String = "",
    ): JSONObject {
        val total = items.size
        val size = normalizeInt(pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE)
        val totalPages = maxOf(1, Math.ceil(total.toDouble() / size).toInt())
        val currentPage = normalizeInt(page, 1, 1, totalPages)
        val offset = (currentPage - 1) * size

        var pageItems = items.drop(offset).take(size)
            .map { compactApprovalItem(it) }
            .toMutableList()
        if (pageItems.isEmpty() && total > 0) {
            pageItems = mutableListOf(placeholderFor(items[0]))
        }

        val base = JSONObject()
        base.put("v", PROTOCOL_VERSION)
        base.put("t", "state")
        base.put("online", online)
        base.put("syncedAt", normalizeTimestamp(syncedAt))
        base.put("seq", normalizeIntLong(seq, 0L, 0L, MAX_SAFE_INTEGER))
        base.put("page", currentPage)
        base.put("pageSize", size)
        base.put("total", total)

        // hasMore reflects the number of items this page actually returns, so a
        // budget-forced placeholder still signals remaining approvals. Key order
        // stays on-wire identical: hasMore before optional env/err and items.
        fun packetFor(items: List<JSONObject>): JSONObject {
            val packet = copyObject(base)
            packet.put("hasMore", offset + items.size < total)
            if (env.isNotEmpty()) packet.put("env", truncateText(env, 20))
            if (err.isNotEmpty()) packet.put("err", truncateText(err, 60))
            return withItems(packet, items)
        }

        var packet = packetFor(pageItems)
        if (jsJsonUtf8Length(packet) <= maxBytes) return packet

        for (level in 1..3) {
            pageItems = pageItems.map { shrinkItem(it, level) }.toMutableList()
            packet = packetFor(pageItems)
            if (jsJsonUtf8Length(packet) <= maxBytes) return packet
        }

        val fallback = if (items.isNotEmpty()) items[if (offset < items.size) offset else 0] else JSONObject()
        pageItems = mutableListOf(placeholderFor(fallback))
        packet = packetFor(pageItems)
        // Hard budget invariant: never hand the band a page above its byte ceiling.
        require(jsJsonUtf8Length(packet) <= maxBytes) {
            "state packet exceeds budget: ${jsJsonUtf8Length(packet)} > $maxBytes"
        }
        return packet
    }

    /** Build one phone -> band acknowledgement. `status` is a strict enum. */
    fun buildAckPacket(
        id: String = "",
        rev: String = "",
        opId: String = "",
        status: String,
        msg: String = "",
    ): JSONObject {
        if (status !in ACK_STATUSES) {
            throw IllegalArgumentException("invalid ack status: $status")
        }
        val packet = JSONObject()
        packet.put("v", PROTOCOL_VERSION)
        packet.put("t", "ack")
        packet.put("id", id)
        packet.put("rev", rev)
        packet.put("opId", opId)
        packet.put("status", status)
        if (msg.isNotEmpty()) packet.put("msg", truncateText(msg, 60))
        return packet
    }

    fun buildPongPacket(n: Number, ts: Long): JSONObject {
        val packet = JSONObject()
        packet.put("v", PROTOCOL_VERSION)
        packet.put("t", "pong")
        val value = n.toDouble()
        packet.put(
            "n",
            if (value.isFinite() && value == Math.floor(value) && Math.abs(value) <= MAX_SAFE_INTEGER.toDouble()) {
                value.toLong()
            } else {
                value
            },
        )
        packet.put("ts", ts)
        packet.put("app", WATCH_APP_PACKAGE)
        return packet
    }

    // ---------------------------------------------------------------------
    // Band -> phone parser
    // ---------------------------------------------------------------------

    fun parseWatchMessage(raw: Any?): WatchMessage {
        val msg: Any? = if (raw is String) {
            try {
                JSONObject(raw)
            } catch (_: Exception) {
                return WatchMessage(false, error = "invalid_json")
            }
        } else {
            raw
        }
        if (msg !is JSONObject) return WatchMessage(false, error = "invalid_message")

        val version = rawValue(msg, "v")
        if (!(version is Number && version.toDouble() == 2.0)) {
            return WatchMessage(false, error = "unsupported_protocol_version")
        }

        val type = rawValue(msg, "t")
        if (type == "sync") return WatchMessage(true, type = "sync")

        if (type == "page") {
            val page = jsNumber(rawValue(msg, "page"))
            if (!page.isFinite() || page != Math.floor(page) || page < 1.0) {
                return WatchMessage(false, error = "invalid_page")
            }
            return WatchMessage(true, type = "page", page = page.toInt())
        }

        if (type == "ping") {
            val n = if (!msg.has("n")) Double.NaN else jsNumber(msg.get("n"))
            if (!n.isFinite()) return WatchMessage(false, error = "invalid_ping")
            return WatchMessage(true, type = "ping", n = n)
        }

        if (type == "decide") {
            val idValue = rawValue(msg, "id")
            val tidValue = rawValue(msg, "tid")
            val revValue = rawValue(msg, "rev")
            val decisionValue = rawValue(msg, "d")
            val opValue = rawValue(msg, "opId")

            val id = if (idValue is String) idValue.trim() else ""
            val tid = if (tidValue is String) tidValue.trim() else ""
            val rev = if (revValue is String) revValue.trim().lowercase() else ""
            val decision = if (decisionValue is String) decisionValue.trim() else ""
            val opId = if (opValue is String) opValue.trim() else ""

            if (id.isEmpty() || tid.isEmpty()) return WatchMessage(false, error = "invalid_message")
            if (!Regex("^[0-9a-f]{16}$").matches(rev)) {
                return WatchMessage(false, error = "invalid_revision")
            }
            if (decision !in VALID_WATCH_DECISIONS) {
                return WatchMessage(false, error = "invalid_decision")
            }
            if (opId.isEmpty()) return WatchMessage(false, error = "invalid_op_id")

            return WatchMessage(
                ok = true,
                type = "decide",
                requestId = id,
                threadId = tid,
                rev = rev,
                decision = decision,
                opId = opId,
            )
        }

        return WatchMessage(false, error = "invalid_message")
    }

    // ---------------------------------------------------------------------
    // JS-compatible JSON serialization
    // ---------------------------------------------------------------------

    /**
     * Serialize exactly like `JSON.stringify` for the packet shapes we build.
     * This keeps the 1500-byte budget identical to the shared JS contract and
     * is also what the transport writes to the band.
     */
    fun encodePacket(packet: JSONObject): String = jsJsonString(packet)

    fun jsJsonString(value: Any?): String {
        val builder = StringBuilder()
        writeJsJson(value, builder)
        return builder.toString()
    }

    fun jsJsonUtf8Length(value: Any?): Int = utf8Length(jsJsonString(value))

    private fun writeJsJson(value: Any?, builder: StringBuilder) {
        when (value) {
            null, JSONObject.NULL -> builder.append("null")
            is String -> writeJsonString(value, builder)
            is Boolean -> builder.append(if (value) "true" else "false")
            is Int, is Long, is Short, is Byte -> builder.append(value.toString())
            is Float, is Double -> builder.append(numberToString(value as Number))
            is JSONObject -> {
                builder.append('{')
                val keys = value.keys()
                var first = true
                while (keys.hasNext()) {
                    val key = keys.next()
                    if (!first) builder.append(',')
                    first = false
                    writeJsonString(key, builder)
                    builder.append(':')
                    writeJsJson(value.get(key), builder)
                }
                builder.append('}')
            }
            is JSONArray -> {
                builder.append('[')
                for (index in 0 until value.length()) {
                    if (index > 0) builder.append(',')
                    writeJsJson(value.opt(index), builder)
                }
                builder.append(']')
            }
            is Number -> builder.append(numberToString(value))
            else -> writeJsonString(value.toString(), builder)
        }
    }

    private fun writeJsonString(text: String, builder: StringBuilder) {
        builder.append('"')
        var index = 0
        while (index < text.length) {
            val ch = text[index]
            when (ch) {
                '"' -> builder.append("\\\"")
                '\\' -> builder.append("\\\\")
                '\b' -> builder.append("\\b")
                '\u000C' -> builder.append("\\f")
                '\n' -> builder.append("\\n")
                '\r' -> builder.append("\\r")
                '\t' -> builder.append("\\t")
                else -> {
                    val code = ch.code
                    if (code < 0x20) {
                        appendUnicodeEscape(code, builder)
                    } else if (code in 0xD800..0xDBFF) {
                        if (index + 1 < text.length && text[index + 1].code in 0xDC00..0xDFFF) {
                            builder.append(ch)
                            builder.append(text[index + 1])
                            index += 1
                        } else {
                            appendUnicodeEscape(code, builder)
                        }
                    } else if (code in 0xDC00..0xDFFF) {
                        appendUnicodeEscape(code, builder)
                    } else {
                        builder.append(ch)
                    }
                }
            }
            index += 1
        }
        builder.append('"')
    }

    private fun appendUnicodeEscape(code: Int, builder: StringBuilder) {
        builder.append("\\u")
        val hex = Integer.toHexString(code)
        for (padding in hex.length until 4) builder.append('0')
        builder.append(hex)
    }
}
