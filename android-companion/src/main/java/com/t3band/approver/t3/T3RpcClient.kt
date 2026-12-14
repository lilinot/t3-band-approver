package com.t3band.approver.t3

import com.t3band.approver.protocol.ProtocolV2
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.time.Instant
import java.time.OffsetDateTime
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * Production T3 Code Effect RPC v2 client.
 *
 * Transport is injected so the same state machine is exercised by JVM tests
 * without Android or a live WebSocket.
 */
class T3RpcClient(
    private val transportFactory: RpcTransportFactory,
    private val now: () -> Long = System::currentTimeMillis,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val reconnectEnabled: Boolean = true,
    private val reconnectDelayMs: (Int) -> Long = { attempt ->
        min(30_000L, 1_000L shl min(attempt, 5))
    },
    private val projectionRetryDelayMs: (Int) -> Long = { attempt ->
        min(15_000L, 1_000L shl min(attempt, 4))
    },
) : T3ApprovalSource {

    data class T3Endpoints(val httpBase: String, val wsUrl: String)

    /** Immutable reconnect snapshot: validated against the live generation. */
    private data class ConnectSession(
        val endpoints: T3Endpoints,
        val token: String,
        val generation: Long,
    )

    data class PairingResult(
        val accessToken: String,
        val tokenType: String,
        val expiresIn: Long?,
        val scope: String,
    )

    companion object {
        const val T3_ORCHESTRATION_PROTOCOL_VERSION = "2"
        const val T3_GRANT_TYPE_TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange"
        const val T3_TOKEN_TYPE_BOOTSTRAP = "urn:t3:params:oauth:token-type:environment-bootstrap"
        const val T3_TOKEN_TYPE_ACCESS = "urn:ietf:params:oauth:token-type:access_token"
        const val T3_APPROVER_SCOPES = "orchestration:read orchestration:operate"

        private const val COMMAND_TTL_MS = 15_000L
        private const val MAX_PROJECTION_ATTEMPTS = 5

        private val defaultHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                // A pairing exchange must never be redirected to a different
                // host: that would leak the one-time code to a third party.
                .followRedirects(false)
                .followSslRedirects(false)
                .build()
        }

        /**
         * Canonical HTTP base for a user-supplied T3 Connect / server URL.
         *
         * This is the single normalization used for what the companion stores,
         * the GCM AAD that binds the token to an endpoint, and the endpoint the
         * RPC client actually connects to. One implementation means a token can
         * never be encrypted for a URL that differs from the one it is sent to.
         */
        @JvmStatic
        fun canonicalServerBaseUrl(rawUrl: String): String {
            var trimmed = rawUrl.trim()
            require(trimmed.isNotEmpty()) { "请填写 T3 Connect 地址" }
            if (!Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(trimmed)) {
                trimmed = "https://$trimmed"
            }

            val schemeMatch = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*)://").find(trimmed)
                ?: throw IllegalArgumentException("无法识别的 T3 地址")
            val scheme = schemeMatch.groupValues[1].lowercase()
            if (scheme !in setOf("http", "https", "ws", "wss")) {
                throw SecurityException("仅支持 http(s)/ws(s) 协议，拒绝 $scheme")
            }

            // Reject query/fragment/user-info on the RAW string, never on a
            // parsed URI: `https://host?`, `https://host#` and `https://@host`
            // all parse with empty components and would otherwise slip through.
            if (trimmed.contains("?") || trimmed.contains("#")) {
                throw SecurityException("T3 地址不得包含查询参数或片段")
            }
            val authorityStart = trimmed.indexOf("://") + 3
            val authorityEnd = trimmed.indexOfAny(charArrayOf('/', '?', '#'), authorityStart)
                .let { if (it < 0) trimmed.length else it }
            if (trimmed.substring(authorityStart, authorityEnd).contains("@")) {
                throw SecurityException("T3 地址不得包含用户名/密码凭据")
            }

            val httpBase = trimmed
                .replace(Regex("/+$"), "")
                .replace(Regex("^wss://", RegexOption.IGNORE_CASE), "https://")
                .replace(Regex("^ws://", RegexOption.IGNORE_CASE), "http://")
                .replace(Regex("/ws$", RegexOption.IGNORE_CASE), "")

            val uri = try {
                URI(httpBase)
            } catch (error: Exception) {
                throw IllegalArgumentException("T3 地址格式无效: ${error.message}")
            }
            uri.host ?: throw IllegalArgumentException("T3 地址缺少主机名")
            return httpBase
        }

        @JvmStatic
        fun normalizeEndpoints(rawUrl: String, allowInsecureLanHttp: Boolean = false): T3Endpoints {
            val httpBase = canonicalServerBaseUrl(rawUrl)
            val uri = try {
                URI(httpBase)
            } catch (error: Exception) {
                throw IllegalArgumentException("T3 地址格式无效: ${error.message}")
            }
            val host = uri.host?.lowercase()
                ?: throw IllegalArgumentException("T3 地址缺少主机名")
            val loopback = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
            val isPlainHttp = httpBase.startsWith("http://", ignoreCase = true)
            if (isPlainHttp && !loopback) {
                if (!allowInsecureLanHttp) {
                    throw SecurityException("拒绝非 loopback 的明文 HTTP；请改用 HTTPS，或显式勾选允许局域网明文 HTTP")
                }
                // Even with the LAN opt-in, plaintext is limited to RFC1918 and
                // Tailscale CGNAT IPv4 literals. Public hosts must use HTTPS.
                if (!isPrivateLanIpv4(host)) {
                    throw SecurityException("拒绝明文 HTTP：仅允许 loopback 或内网/Tailscale IPv4 字面量")
                }
            }

            val wsBase = httpBase
                .replaceFirst(Regex("^https://", RegexOption.IGNORE_CASE), "wss://")
                .replaceFirst(Regex("^http://", RegexOption.IGNORE_CASE), "ws://")
            val wsUrl = "$wsBase/ws?orchestrationProtocol=$T3_ORCHESTRATION_PROTOCOL_VERSION"
            return T3Endpoints(httpBase, wsUrl)
        }

        private fun isPrivateLanIpv4(host: String): Boolean {
            val parts = host.split(".")
            if (parts.size != 4) return false
            val octets = parts.map { part ->
                part.toIntOrNull()?.takeIf { it in 0..255 } ?: return false
            }
            val a = octets[0]
            val b = octets[1]
            return when {
                a == 10 -> true
                a == 172 && b in 16..31 -> true
                a == 192 && b == 168 -> true
                a == 100 && b in 64..127 -> true
                else -> false
            }
        }

        /**
         * Exchange a one-time T3 pairing code for a scoped Bearer access token.
         */
        suspend fun exchangePairingCode(
            serverUrl: String,
            pairingCode: String,
            allowInsecureLanHttp: Boolean = false,
            client: OkHttpClient = defaultHttpClient,
        ): PairingResult {
            val endpoints = normalizeEndpoints(serverUrl, allowInsecureLanHttp)
            val code = pairingCode.trim()
            require(code.isNotEmpty()) { "请填写配对码" }

            val body = FormBody.Builder()
                .add("grant_type", T3_GRANT_TYPE_TOKEN_EXCHANGE)
                .add("subject_token", code)
                .add("subject_token_type", T3_TOKEN_TYPE_BOOTSTRAP)
                .add("requested_token_type", T3_TOKEN_TYPE_ACCESS)
                .add("scope", T3_APPROVER_SCOPES)
                .add("client_label", "Mi Band 10 Pro (Android Companion)")
                .add("client_device_type", "mobile")
                .add("client_os", "android")
                .build()
            val request = Request.Builder()
                .url("${endpoints.httpBase}/oauth/token")
                .header("Accept", "application/json")
                .post(body)
                .build()

            return kotlinx.coroutines.withContext(Dispatchers.IO) {
                client.newCall(request).execute().use { response ->
                    val text = response.body?.string().orEmpty()
                    val parsed = try {
                        JSONObject(text)
                    } catch (_: Exception) {
                        null
                    }
                    if (!response.isSuccessful) {
                        val message = parsed?.optString("message")?.takeIf { it.isNotBlank() }
                            ?: parsed?.optString("error_description")?.takeIf { it.isNotBlank() }
                            ?: parsed?.optString("reason")?.takeIf { it.isNotBlank() }
                            ?: "HTTP ${response.code}"
                        throw IllegalStateException("配对换取 Token 失败: $message")
                    }
                    val token = parsed?.optString("access_token").orEmpty()
                    if (token.isBlank()) throw IllegalStateException("服务端未返回 access_token")
                    PairingResult(
                        accessToken = token,
                        tokenType = parsed?.optString("token_type")?.takeIf { it.isNotBlank() } ?: "Bearer",
                        expiresIn = if (parsed != null && parsed.has("expires_in")) parsed.optLong("expires_in") else null,
                        scope = parsed?.optString("scope")?.takeIf { it.isNotBlank() } ?: T3_APPROVER_SCOPES,
                    )
                }
            }
        }
    }

    private data class PendingRequest(
        val id: String,
        val kind: String,
        val createdAtMs: Long,
        val userOnly: Boolean,
    )

    private data class ThreadState(
        val threadId: String,
        val title: String,
        val pending: PendingRequest?,
    )

    private data class ApprovalDetail(
        val requestKind: String,
        val prompt: String,
        val reason: String,
        val userOnly: Boolean,
    )

    private sealed class RpcMeta {
        data object SubscribeShell : RpcMeta()
        data class Projection(val threadId: String, val requestId: String) : RpcMeta()
        data class Dispatch(
            val key: String,
            val requestId: String,
            val threadId: String,
            val decision: String,
            val opId: String,
        ) : RpcMeta()
    }

    private data class CommandRecord(val commandId: String, val sentAt: Long)

    private data class DispatchCallback(
        val key: String,
        val requestKey: String,
        val commandId: String,
        val threadId: String,
        val requestId: String,
        val decision: String,
        val opId: String,
        val callback: (DecisionOutcome) -> Unit,
    )

    var state: T3ConnectionState = T3ConnectionState.DISCONNECTED
        private set(value) {
            field = value
            onStateChanged?.invoke(value)
        }

    var lastError: String = ""
        private set

    var onStateChanged: ((T3ConnectionState) -> Unit)? = null
    var onLog: ((String) -> Unit)? = null
    var onDecisionResult: ((DecisionResult) -> Unit)? = null

    // Multi-subscriber change listeners: attaching the coordinator must never
    // clobber the runtime's UI listener (and vice versa).
    private val changeListeners = CopyOnWriteArrayList<() -> Unit>()

    private val lock = Any()

    private var transport: RpcTransport? = null
    private var reconnectJob: Job? = null
    private var manualDisconnect = false
    private var serverUrl = ""
    private var accessToken = ""
    private var allowInsecureLanHttp = false
    private var nextRpcId = 1L
    private var shellSubId: String? = null
    private var snapshotSeen = false
    // Wall-clock time of the last *real* T3 server frame. Never advanced by a
    // local push or a watch sync: the band's staleness hint must reflect
    // upstream freshness, not our own optimism.
    private var lastServerSyncedAtMs = 0L

    // Monotonic generation: late callbacks from a replaced transport are ignored.
    private var connectionGeneration = 0L

    private val threads = LinkedHashMap<String, ThreadState>()
    private val details = HashMap<String, ApprovalDetail>()
    private val pendingRpcMeta = HashMap<String, RpcMeta>()
    private val inFlightProjection = HashMap<String, String>()
    private val projectionAttempts = HashMap<String, Int>()
    private val appliedCommands = HashMap<String, CommandRecord>()
    private val inFlightRequests = HashMap<String, Long>()
    private val dispatchCallbacks = HashMap<String, DispatchCallback>()
    private val dispatchTimeouts = HashMap<String, Job>()

    override fun isOnlineSynced(): Boolean =
        synchronized(lock) { state == T3ConnectionState.ONLINE_SYNCED }

    override fun lastServerSyncedAt(): Long = synchronized(lock) { lastServerSyncedAtMs }

    /**
     * Confirm upstream liveness when the last server frame is older than
     * [maxAgeMs]. A watch `sync` calls this so the returned `syncedAt` reflects
     * the server, not merely the fact that we are still connected.
     */
    override fun pingServerIfStale(maxAgeMs: Long) {
        synchronized(lock) {
            if (state != T3ConnectionState.ONLINE_SYNCED) return
            if (now() - lastServerSyncedAtMs < maxAgeMs) return
            sendText(JSONObject().put("_tag", "Ping").toString())
        }
    }

    override fun addChangeListener(listener: () -> Unit) {
        changeListeners.addIfAbsent(listener)
    }

    override fun removeChangeListener(listener: () -> Unit) {
        changeListeners.remove(listener)
    }

    override fun setDecisionListener(listener: ((DecisionResult) -> Unit)?) {
        onDecisionResult = listener
    }

    fun connect(rawUrl: String, token: String, allowInsecureLanHttp: Boolean): Boolean {
        val url = rawUrl.trim()
        val bearer = token.trim()
        if (url.isEmpty()) {
            failLocal("请先填写 T3 Connect 地址")
            return false
        }
        if (bearer.isEmpty()) {
            failLocal("请先通过配对码换取或填写 Bearer Token")
            return false
        }

        val endpoints = try {
            normalizeEndpoints(url, allowInsecureLanHttp)
        } catch (error: Exception) {
            failLocal(error.message ?: "T3 地址校验失败")
            return false
        }

        synchronized(lock) {
            manualDisconnect = false
            serverUrl = url
            accessToken = bearer
            this.allowInsecureLanHttp = allowInsecureLanHttp
            reconnectJob?.cancel()
            reconnectJob = null
            closeTransport()
            failPendingDispatchesLocked(DecisionOutcome.FAILED)
            resetProtocolState(clearThreads = true)
            return openTransport(endpoints, bearer)
        }
    }

    private fun openTransport(
        endpoints: T3Endpoints,
        token: String,
        expectedGeneration: Long? = null,
    ): Boolean {
        var gen = 0L
        synchronized(lock) {
            if (expectedGeneration != null && expectedGeneration != connectionGeneration) return false
            gen = ++connectionGeneration
            state = T3ConnectionState.CONNECTING
            lastError = ""
        }
        return try {
            val opened = transportFactory.open(
                endpoints.wsUrl,
                mapOf("Authorization" to "Bearer $token"),
                object : RpcTransportListener {
                    override fun onOpen() {
                        // The generation check and every state change share one
                        // critical section so an old socket can never mutate or
                        // close the current one.
                        synchronized(lock) {
                            if (gen != connectionGeneration) return
                            state = T3ConnectionState.HANDSHAKING
                            onLog?.invoke("\u5df2\u8fde\u63a5 T3 \u670d\u52a1\u7aef (${endpoints.wsUrl})")
                            startShellSubscription()
                        }
                    }

                    override fun onText(text: String) {
                        synchronized(lock) {
                            if (gen != connectionGeneration) return
                            handleTextLocked(text)
                        }
                    }

                    override fun onClosed(code: Int, reason: String) {
                        handleGenerationFailure(gen, reason.ifBlank { "\u8fde\u63a5\u5173\u95ed ($code)" })
                    }

                    override fun onFailure(error: Throwable) {
                        handleGenerationFailure(gen, error.message ?: "WebSocket \u8fde\u63a5\u5931\u8d25")
                    }
                },
            )
            synchronized(lock) {
                if (gen != connectionGeneration) {
                    try { opened.close() } catch (_: Exception) { }
                    return false
                }
                transport = opened
            }
            true
        } catch (error: Exception) {
            handleGenerationFailure(gen, error.message ?: "\u8fde\u63a5\u5931\u8d25")
            false
        }
    }

    /**
     * Failure path for one specific socket generation: the generation check,
     * every state mutation and closing the stale transport all happen under
     * the same lock, so a late callback can never tear down a newer socket.
     */
    private fun handleGenerationFailure(gen: Long, message: String) {
        var shouldReconnect = false
        synchronized(lock) {
            if (gen != connectionGeneration) return
            closeTransport()
            failPendingDispatchesLocked(DecisionOutcome.FAILED)
            pendingRpcMeta.clear()
            inFlightProjection.clear()
            resetProtocolState(clearThreads = true)
            lastError = message
            onLog?.invoke("T3 \u8fde\u63a5\u5931\u8d25: $message")
            state = if (manualDisconnect) T3ConnectionState.DISCONNECTED else T3ConnectionState.RECONNECTING
            shouldReconnect = !manualDisconnect && reconnectEnabled &&
                serverUrl.isNotBlank() && accessToken.isNotBlank()
        }
        emitApprovals()
        if (shouldReconnect) scheduleReconnect()
    }

    fun disconnect() {
        synchronized(lock) {
            manualDisconnect = true
            reconnectJob?.cancel()
            reconnectJob = null
            closeTransport()
            failPendingDispatchesLocked(DecisionOutcome.FAILED)
            pendingRpcMeta.clear()
            resetProtocolState(clearThreads = true)
            state = T3ConnectionState.DISCONNECTED
            lastError = ""
            onLog?.invoke("已手动断开 T3 连接")
        }
        emitApprovals()
    }

    fun handleText(text: String) {
        synchronized(lock) {
            handleTextLocked(text)
        }
    }

    private fun handleTextLocked(text: String) {
        val parsed = try {
            JSONObject(text)
        } catch (_: Exception) {
            try {
                JSONArray(text)
            } catch (_: Exception) {
                return
            }
        }
        if (parsed is JSONArray) {
            for (index in 0 until parsed.length()) {
                parsed.optJSONObject(index)?.let { handleFrame(it) }
            }
        } else if (parsed is JSONObject) {
            handleFrame(parsed)
        }
    }

    private fun handleFrame(frame: JSONObject) {
        when (frame.optString("_tag")) {
            "Ping" -> {
                lastServerSyncedAtMs = now()
                sendText("{\"_tag\":\"Pong\"}")
            }
            "Pong" -> {
                lastServerSyncedAtMs = now()
                emitApprovals()
            }
            "Defect" -> {
                val message = frame.optJSONObject("defect")?.optString("message")
                    ?.takeIf { it.isNotBlank() } ?: "T3 RPC 协议错误"
                handleGenerationFailure(connectionGeneration, message)
            }
            "Chunk" -> handleChunk(frame)
            "Exit" -> handleExit(frame)
        }
    }

    private fun handleChunk(frame: JSONObject) {
        val requestId = frame.opt("requestId")?.toString() ?: return
        if (requestId != shellSubId) return

        // Effect waits for an Ack before sending the next chunk on this stream.
        sendText(JSONObject().put("_tag", "Ack").put("requestId", requestId).toString())

        val values = frame.optJSONArray("values") ?: return
        var changed = false
        for (index in 0 until values.length()) {
            val item = values.optJSONObject(index) ?: continue
            if (applyShellStreamItem(item)) changed = true
        }
        if (changed) emitApprovals()
    }

    private fun applyShellStreamItem(item: JSONObject): Boolean {
        when (item.optString("kind")) {
            "snapshot" -> {
                val snapshot = item.optJSONObject("snapshot") ?: return false
                val threadsArray = snapshot.optJSONArray("threads") ?: JSONArray()
                // Repository identity refreshes reuse `snapshot` with an empty
                // thread list. Preserve the existing pending approvals.
                if (item.has("resolvedRepositoryIdentityRoots") &&
                    item.opt("resolvedRepositoryIdentityRoots") is JSONArray &&
                    threadsArray.length() == 0
                ) {
                    return false
                }

                val snapshotIds = HashSet<String>()
                for (index in 0 until threadsArray.length()) {
                    val thread = threadsArray.optJSONObject(index) ?: continue
                    val id = thread.optString("id")
                    if (id.isNotEmpty()) snapshotIds.add(id)
                }
                val existingIds = threads.keys.toList()
                for (threadId in existingIds) {
                    if (threadId !in snapshotIds) removeThread(threadId)
                }
                for (index in 0 until threadsArray.length()) {
                    threadsArray.optJSONObject(index)?.let { upsertThread(it) }
                }
                snapshotSeen = true
                lastServerSyncedAtMs = now()
                state = T3ConnectionState.ONLINE_SYNCED
                return true
            }
            "thread.updated" -> {
                val thread = item.optJSONObject("thread") ?: return false
                upsertThread(thread)
                lastServerSyncedAtMs = now()
                return true
            }
            "thread.removed" -> {
                val threadId = item.optString("threadId")
                if (threadId.isEmpty()) return false
                return removeThread(threadId)
            }
        }
        return false
    }

    private fun removeThread(threadId: String): Boolean {
        val pendingId = threads[threadId]?.pending?.id
        if (!pendingId.isNullOrEmpty()) {
            details.remove(approvalKey(threadId, pendingId))
            inFlightProjection.remove(approvalKey(threadId, pendingId))
        }
        projectionAttempts.keys.removeIf { it.startsWith("$threadId:") }
        return threads.remove(threadId) != null
    }

    private fun upsertThread(thread: JSONObject) {
        val threadId = thread.optString("id")
        if (threadId.isEmpty()) return

        val previous = threads[threadId]
        val pendingObject = thread.optJSONObject("pendingRuntimeRequest")
        val pending = pendingObject?.let {
            val id = it.optString("id")
            val parsed = parseIsoMillisOrNull(it.optString("createdAt"))
            // A missing/invalid createdAt must resolve to one stable fallback,
            // otherwise the derived revision drifts on every re-read.
            val stableFallback = previous?.pending
                ?.takeIf { prior -> prior.id == id }
                ?.createdAtMs
                ?: now()
            PendingRequest(
                id = id,
                kind = it.optString("kind", "permission"),
                createdAtMs = parsed ?: stableFallback,
                userOnly = it.optBoolean("userOnly", false),
            )
        }

        val previousPendingId = previous?.pending?.id
        if (previousPendingId != null && previousPendingId != pending?.id) {
            details.remove(approvalKey(threadId, previousPendingId))
            inFlightProjection.remove(approvalKey(threadId, previousPendingId))
        }

        val title = thread.optString("title").takeIf { it.isNotEmpty() } ?: "未命名线程"
        threads[threadId] = ThreadState(threadId, title, pending)

        if (pending != null && pending.id.isNotEmpty() &&
            !details.containsKey(approvalKey(threadId, pending.id)) &&
            inFlightProjection[approvalKey(threadId, pending.id)] != pending.id
        ) {
            fetchThreadProjection(threadId, pending.id)
        }
    }

    private fun fetchThreadProjection(threadId: String, requestId: String) {
        inFlightProjection[approvalKey(threadId, requestId)] = requestId
        val id = nextId()
        pendingRpcMeta[id] = RpcMeta.Projection(threadId, requestId)
        sendText(
            buildRequest(
                id,
                "orchestration.getThreadProjection",
                JSONObject().put("threadId", threadId),
            ),
        )
    }

    private fun handleExit(frame: JSONObject) {
        val requestId = frame.opt("requestId")?.toString() ?: return
        val meta = pendingRpcMeta.remove(requestId) ?: return
        val exit = frame.optJSONObject("exit")
        val success = exit?.optString("_tag") == "Success"

        when (meta) {
            RpcMeta.SubscribeShell -> {
                shellSubId = null
                handleGenerationFailure(connectionGeneration, extractExitError(exit) ?: "T3 待批阅订阅已结束")
            }
            is RpcMeta.Projection -> {
                val key = approvalKey(meta.threadId, meta.requestId)
                if (inFlightProjection[key] == meta.requestId) {
                    inFlightProjection.remove(key)
                }
                if (threads[meta.threadId]?.pending?.id != meta.requestId) return
                if (success) {
                    val value = exit?.optJSONObject("value")
                    val detail = value?.let { extractApprovalDetail(it, meta.requestId) }
                    if (detail != null) {
                        details[key] = detail
                        projectionAttempts.remove(projectionKey(meta.threadId, meta.requestId))
                        lastServerSyncedAtMs = now()
                        emitApprovals()
                    }
                } else {
                    onLog?.invoke(extractExitError(exit) ?: "读取 T3 审批详情失败")
                    scheduleProjectionRetry(meta.threadId, meta.requestId)
                }
            }
            is RpcMeta.Dispatch -> {
                if (success) {
                    completeDispatchLocked(requestId, DecisionOutcome.APPLIED, "已提交")
                } else {
                    val error = extractExitError(exit) ?: "T3 拒绝了审批请求"
                    val outcome = if (isExpiredError(error)) {
                        DecisionOutcome.EXPIRED
                    } else {
                        DecisionOutcome.REJECTED
                    }
                    completeDispatchLocked(requestId, outcome, error)
                }
            }
        }
    }

    private fun scheduleProjectionRetry(threadId: String, requestId: String) {
        val key = projectionKey(threadId, requestId)
        val attempt = (projectionAttempts[key] ?: 0) + 1
        projectionAttempts[key] = attempt
        if (attempt > MAX_PROJECTION_ATTEMPTS) {
            onLog?.invoke("审批详情重试次数已用尽: $requestId")
            return
        }
        scope.launch {
            delay(projectionRetryDelayMs(attempt))
            synchronized(lock) {
                if (state == T3ConnectionState.DISCONNECTED || manualDisconnect) return@launch
                if (threads[threadId]?.pending?.id != requestId) return@launch
                if (details.containsKey(approvalKey(threadId, requestId))) return@launch
                if (inFlightProjection[approvalKey(threadId, requestId)] == requestId) return@launch
                fetchThreadProjection(threadId, requestId)
            }
        }
    }

    private fun projectionKey(threadId: String, requestId: String): String = "$threadId:$requestId"

    private fun extractApprovalDetail(projection: JSONObject, requestId: String): ApprovalDetail? {
        val candidateLists = mutableListOf<Pair<String, JSONArray>>()
        for (name in listOf("runtimeRequests", "visibleTurnItems", "items", "turnItems")) {
            projection.optJSONArray(name)?.let { candidateLists.add(name to it) }
        }
        projection.optJSONArray("turns")?.let { turns ->
            for (index in 0 until turns.length()) {
                turns.optJSONObject(index)?.optJSONArray("items")?.let {
                    candidateLists.add("turns[$index].items" to it)
                }
            }
        }

        // Every list is scanned: the same (threadId, requestId) can appear in
        // more than one place, and `userOnly` must be the strict OR of all
        // copies. Returning on the first hit could miss a `userOnly: true` in
        // `runtimeRequests` and wrongly let the band approve it.
        var found: ApprovalDetail? = null
        for ((name, list) in candidateLists) {
            for (index in 0 until list.length()) {
                val entry = list.optJSONObject(index) ?: continue
                val item = entry.optJSONObject("item") ?: entry
                if (item.optString("requestId") != requestId) continue
                if (name != "runtimeRequests" && item.optString("type") != "approval_request") continue
                val userOnly = item.optBoolean("userOnly", false)
                val current = found
                found = if (current == null) {
                    ApprovalDetail(
                        requestKind = item.optString("requestKind", "permission"),
                        prompt = item.optString("prompt").ifEmpty { item.optString("description") },
                        reason = item.optString("reason"),
                        userOnly = userOnly,
                    )
                } else {
                    // Merge instead of early-returning: a sparse
                    // `runtimeRequests` copy must not shadow the richer
                    // prompt/reason from the turn items.
                    current.copy(
                        userOnly = current.userOnly || userOnly,
                        prompt = current.prompt.ifEmpty {
                            item.optString("prompt").ifEmpty { item.optString("description") }
                        },
                        reason = current.reason.ifEmpty { item.optString("reason") },
                    )
                }
            }
        }
        return found
    }

    override fun pendingApprovals(): List<PendingApproval> = synchronized(lock) {
        pendingApprovalsLocked()
    }

    private fun pendingApprovalsLocked(): List<PendingApproval> {
        val result = mutableListOf<PendingApproval>()
        for (thread in threads.values) {
            val pending = thread.pending ?: continue
            if (pending.id.isEmpty()) continue
            val detail = details[approvalKey(thread.threadId, pending.id)]
            val fallbackPrompt = if (pending.kind == "user_input") {
                "Agent \u6b63\u5728\u7b49\u5f85\u8f93\u5165\uff0c\u8bf7\u67e5\u770b\u624b\u673a T3"
            } else {
                "\u7b49\u5f85\u6279\u9605 (${pending.kind.ifEmpty { "permission" }})"
            }
            result.add(
                PendingApproval(
                    requestId = pending.id,
                    threadId = thread.threadId,
                    threadTitle = thread.title,
                    requestKind = detail?.requestKind?.takeIf { it.isNotEmpty() }
                        ?: pending.kind.ifEmpty { "permission" },
                    prompt = detail?.prompt?.takeIf { it.isNotEmpty() } ?: fallbackPrompt,
                    reason = detail?.reason ?: "",
                    detailReady = detail != null,
                    userOnly = pending.userOnly || detail?.userOnly == true || pending.kind == "user_input",
                    createdAtMs = pending.createdAtMs,
                ),
            )
        }
        return result.sortedBy { it.createdAtMs }
    }

    override fun respond(
        requestId: String,
        threadId: String,
        decision: String,
        opId: String,
        rev: String,
        onOutcome: (DecisionOutcome) -> Unit,
    ) {
        // Exactly-once delivery: a failed send can race the connection-failure
        // path, so both routes funnel through this guard.
        val delivered = AtomicBoolean(false)
        val deliver: (DecisionOutcome) -> Unit = { outcome ->
            if (delivered.compareAndSet(false, true)) onOutcome(outcome)
        }
        var immediate: DecisionOutcome? = null
        synchronized(lock) {
            immediate = respondLocked(requestId, threadId, decision, opId, rev, deliver)
        }
        immediate?.let { deliver(it) }
    }

    override fun respondIfRevMatches(
        threadId: String,
        requestId: String,
        expectedRev: String,
        decision: String,
        opId: String,
        evaluate: (PendingApproval) -> RevGuardEvaluation,
        onOutcome: (DecisionOutcome) -> Unit,
    ): RevGuardResult {
        val delivered = AtomicBoolean(false)
        val deliver: (DecisionOutcome) -> Unit = { outcome ->
            if (delivered.compareAndSet(false, true)) onOutcome(outcome)
        }
        var result: RevGuardResult = RevGuardResult.Failed
        var immediate: DecisionOutcome? = null
        // One critical section: read the freshest pending approval, run the
        // caller's revision/permission gate, register in-flight and send. A
        // concurrent snapshot can never land between the rev check and send.
        synchronized(lock) {
            if (state != T3ConnectionState.ONLINE_SYNCED) {
                result = RevGuardResult.Failed
            } else {
                val target = pendingApprovalsLocked().firstOrNull {
                    it.threadId == threadId && it.requestId == requestId
                }
                if (target == null) {
                    result = RevGuardResult.NotFound
                } else {
                    val evaluation = evaluate(target)
                    val reject = evaluation.rejectMessage
                    when {
                        evaluation.rev != expectedRev -> result = RevGuardResult.RevMismatch
                        reject != null -> result = RevGuardResult.Rejected(reject)
                        else -> {
                            immediate = respondLocked(
                                requestId,
                                threadId,
                                decision,
                                opId,
                                expectedRev,
                                deliver,
                            )
                            result = if (immediate == DecisionOutcome.FAILED) {
                                RevGuardResult.Failed
                            } else {
                                RevGuardResult.Dispatched
                            }
                        }
                    }
                }
            }
        }
        immediate?.let { deliver(it) }
        return result
    }

    /** Core dispatch; the caller must hold [lock]. Returns an immediate outcome, if any. */
    private fun respondLocked(
        requestId: String,
        threadId: String,
        decision: String,
        opId: String,
        rev: String,
        deliver: (DecisionOutcome) -> Unit,
    ): DecisionOutcome? {
        val requestKey = approvalKey(threadId, requestId)
        if (state != T3ConnectionState.ONLINE_SYNCED) return DecisionOutcome.FAILED
        if (decision !in ProtocolV2.VALID_WATCH_DECISIONS) return DecisionOutcome.REJECTED
        if (requestId.isBlank() || threadId.isBlank() || opId.isBlank()) return DecisionOutcome.FAILED
        cleanupTtlLocked()
        val key = commandKey(opId, threadId, requestId, rev, decision)
        val existing = appliedCommands[key]
        if (existing != null && now() - existing.sentAt < COMMAND_TTL_MS) {
            // Only a real APPLIED result is cached and replayed.
            return DecisionOutcome.APPLIED
        }
        if (inFlightRequests.containsKey(requestKey)) return DecisionOutcome.FAILED
        inFlightRequests[requestKey] = now()
        val commandId = "band-${ProtocolV2.fnv1a64Hex(key)}"
        val id = nextId()
        pendingRpcMeta[id] = RpcMeta.Dispatch(key, requestId, threadId, decision, opId)
        dispatchCallbacks[id] = DispatchCallback(
            key = key,
            requestKey = requestKey,
            commandId = commandId,
            threadId = threadId,
            requestId = requestId,
            decision = decision,
            opId = opId,
            callback = deliver,
        )
        val payload = JSONObject()
            .put("type", "runtime-request.respond")
            .put("commandId", commandId)
            .put("threadId", threadId)
            .put("requestId", requestId)
            .put("decision", decision)
        val sent = sendText(buildRequest(id, "orchestration.dispatchCommand", payload))
        if (!sent) {
            pendingRpcMeta.remove(id)
            dispatchCallbacks.remove(id)
            inFlightRequests.remove(requestKey)
            return DecisionOutcome.FAILED
        }
        dispatchTimeouts[id] = scope.launch {
            delay(COMMAND_TTL_MS)
            completeDispatch(id, DecisionOutcome.EXPIRED, "\u5ba1\u6279\u63d0\u4ea4\u8d85\u65f6")
        }
        return null
    }
    private fun cleanupTtlLocked() {
        val cutoff = now() - COMMAND_TTL_MS
        appliedCommands.entries.removeIf { it.value.sentAt < cutoff }
        inFlightRequests.entries.removeIf { it.value < cutoff }
    }

    private fun startShellSubscription() {
        resetProtocolState(clearThreads = true)
        val id = nextId()
        shellSubId = id
        pendingRpcMeta[id] = RpcMeta.SubscribeShell
        sendText(buildRequest(id, "orchestration.subscribeShell", JSONObject()))
    }

    private fun resetProtocolState(clearThreads: Boolean) {
        snapshotSeen = false
        lastServerSyncedAtMs = 0L
        shellSubId = null
        pendingRpcMeta.clear()
        inFlightProjection.clear()
        projectionAttempts.clear()
        appliedCommands.clear()
        inFlightRequests.clear()
        dispatchCallbacks.clear()
        for (job in dispatchTimeouts.values) job.cancel()
        dispatchTimeouts.clear()
        if (clearThreads) {
            threads.clear()
            details.clear()
        }
    }

    private fun buildRequest(id: String, tag: String, payload: JSONObject): String =
        JSONObject()
            .put("_tag", "Request")
            .put("id", id)
            .put("tag", tag)
            .put("payload", payload)
            .put("headers", JSONArray())
            .toString()

    private fun nextId(): String = (nextRpcId++).toString()

    private fun sendText(text: String): Boolean {
        // Snapshot the socket and its generation together: a late send failure
        // must fail *that* generation, never a socket that replaced it.
        val (current, gen) = synchronized(lock) { transport to connectionGeneration }
        val socket = current ?: return false
        return try {
            socket.send(text)
        } catch (error: Exception) {
            handleGenerationFailure(gen, "WS 发送失败: ${error.message}")
            false
        }
    }

    private fun scheduleReconnect() {
        if (reconnectJob?.isActive == true) return
        var attempt = 0
        reconnectJob = scope.launch {
            while (true) {
                val shouldContinue = synchronized(lock) {
                    !manualDisconnect && state != T3ConnectionState.ONLINE_SYNCED
                }
                if (!shouldContinue) break
                delay(reconnectDelayMs(attempt))
                attempt += 1
                // Snapshot (endpoint, token, generation) atomically; the
                // generation is re-validated inside openTransport before the
                // snapshot is used to build a socket.
                val session: ConnectSession? = synchronized(lock) {
                    if (manualDisconnect || serverUrl.isBlank() || accessToken.isBlank()) {
                        null
                    } else {
                        try {
                            ConnectSession(
                                endpoints = normalizeEndpoints(serverUrl, allowInsecureLanHttp),
                                token = accessToken,
                                generation = connectionGeneration,
                            )
                        } catch (error: Exception) {
                            lastError = error.message ?: "\u91cd\u8fde\u5730\u5740\u6821\u9a8c\u5931\u8d25"
                            null
                        }
                    }
                }
                if (session == null) break
                onLog?.invoke("\u5c1d\u8bd5\u81ea\u52a8\u91cd\u8fde T3\u2026")
                if (openTransport(session.endpoints, session.token, session.generation)) break
            }
        }
    }
    private fun closeTransport() {
        val current = transport
        transport = null
        connectionGeneration += 1
        try {
            current?.close()
        } catch (_: Exception) {
            // ignore close errors
        }
    }

    private fun failLocal(message: String) {
        lastError = message
        onLog?.invoke(message)
    }

    private fun emitApprovals() {
        for (listener in changeListeners) {
            try {
                listener.invoke()
            } catch (_: Exception) {
                // a broken listener must never break the client
            }
        }
    }

    /**
     * Extract the richest error message from an Effect `Exit` `cause[]`.
     */
    fun extractExitError(exit: JSONObject?): String? {
        if (exit == null) return null
        val causeValue = if (exit.has("cause")) exit.opt("cause") else null
        val causes: List<Any?> = when (causeValue) {
            null, JSONObject.NULL -> emptyList()
            is JSONArray -> (0 until causeValue.length()).map { causeValue.opt(it) }
            else -> listOf(causeValue)
        }
        for (cause in causes) {
            val obj = cause as? JSONObject ?: continue
            for (key in listOf("error", "failure", "defect", "message")) {
                val value = obj.opt(key)
                val message = when (value) {
                    is JSONObject -> value.optString("message")
                    is String -> value
                    else -> ""
                }
                if (message.trim().isNotEmpty()) return message.trim()
            }
        }
        return null
    }

    private fun parseIsoMillisOrNull(value: String): Long? {
        if (value.isBlank()) return null
        return try {
            Instant.parse(value).toEpochMilli()
        } catch (_: Exception) {
            try {
                OffsetDateTime.parse(value).toInstant().toEpochMilli()
            } catch (_: Exception) {
                null
            }
        }
    }

    private fun approvalKey(threadId: String, requestId: String): String =
        "$threadId\u0000$requestId"

    private fun commandKey(
        opId: String,
        threadId: String,
        requestId: String,
        rev: String,
        decision: String,
    ): String = "$opId\u0000$threadId\u0000$requestId\u0000$rev\u0000$decision"

    private fun isExpiredError(message: String): Boolean {
        val lower = message.lowercase()
        return lower.contains("expire") || lower.contains("过期") || lower.contains("超时")
    }

    private fun completeDispatch(rpcId: String, outcome: DecisionOutcome, message: String) {
        var decisionResult: DecisionResult? = null
        var callback: ((DecisionOutcome) -> Unit)? = null
        synchronized(lock) {
            val record = dispatchCallbacks.remove(rpcId) ?: return
            dispatchTimeouts.remove(rpcId)?.cancel()
            inFlightRequests.remove(record.requestKey)
            if (outcome == DecisionOutcome.APPLIED) {
                appliedCommands[record.key] = CommandRecord(record.commandId, now())
                details.remove(approvalKey(record.threadId, record.requestId))
                val thread = threads[record.threadId]
                if (thread != null && thread.pending?.id == record.requestId) {
                    threads[record.threadId] = thread.copy(pending = null)
                }
            }
            decisionResult = DecisionResult(
                requestId = record.requestId,
                threadId = record.threadId,
                opId = record.opId,
                decision = record.decision,
                ok = outcome == DecisionOutcome.APPLIED,
                message = if (outcome == DecisionOutcome.APPLIED) "已提交" else message,
            )
            callback = record.callback
        }
        decisionResult?.let { onDecisionResult?.invoke(it) }
        callback?.invoke(outcome)
        emitApprovals()
    }

    private fun completeDispatchLocked(rpcId: String, outcome: DecisionOutcome, message: String) {
        val record = dispatchCallbacks.remove(rpcId) ?: return
        dispatchTimeouts.remove(rpcId)?.cancel()
        inFlightRequests.remove(record.requestKey)
        if (outcome == DecisionOutcome.APPLIED) {
            appliedCommands[record.key] = CommandRecord(record.commandId, now())
            details.remove(approvalKey(record.threadId, record.requestId))
            val thread = threads[record.threadId]
            if (thread != null && thread.pending?.id == record.requestId) {
                threads[record.threadId] = thread.copy(pending = null)
            }
        }
        onDecisionResult?.invoke(
            DecisionResult(
                requestId = record.requestId,
                threadId = record.threadId,
                opId = record.opId,
                decision = record.decision,
                ok = outcome == DecisionOutcome.APPLIED,
                message = if (outcome == DecisionOutcome.APPLIED) "已提交" else message,
            ),
        )
        record.callback.invoke(outcome)
        emitApprovals()
    }

    private fun failPendingDispatchesLocked(outcome: DecisionOutcome) {
        for (id in dispatchCallbacks.keys.toList()) {
            completeDispatchLocked(id, outcome, "T3 连接已断开")
        }
    }
}
