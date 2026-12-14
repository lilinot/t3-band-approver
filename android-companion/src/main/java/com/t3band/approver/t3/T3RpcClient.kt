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
                .build()
        }

        /**
         * Normalize a user-supplied T3 Connect / server URL into HTTP base and WS URL.
         * Plain HTTP is rejected unless it is loopback or the user explicitly opted
         * into LAN HTTP.
         */
        @JvmStatic
        fun normalizeEndpoints(rawUrl: String, allowInsecureLanHttp: Boolean = false): T3Endpoints {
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

            var httpBase = trimmed
                .replace(Regex("/+$"), "")
                .replace(Regex("^wss://", RegexOption.IGNORE_CASE), "https://")
                .replace(Regex("^ws://", RegexOption.IGNORE_CASE), "http://")
                .replace(Regex("/ws(\\?.*)?$", RegexOption.IGNORE_CASE), "")

            val uri = try {
                URI(httpBase)
            } catch (error: Exception) {
                throw IllegalArgumentException("T3 地址格式无效: ${error.message}")
            }
            val host = uri.host?.lowercase()
                ?: throw IllegalArgumentException("T3 地址缺少主机名")
            val loopback = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
            val isPlainHttp = httpBase.startsWith("http://", ignoreCase = true)
            if (isPlainHttp && !loopback && !allowInsecureLanHttp) {
                throw SecurityException("拒绝非 loopback 的明文 HTTP；请改用 HTTPS，或显式勾选允许局域网明文 HTTP")
            }

            val wsBase = httpBase
                .replaceFirst(Regex("^https://", RegexOption.IGNORE_CASE), "wss://")
                .replaceFirst(Regex("^http://", RegexOption.IGNORE_CASE), "ws://")
            val wsUrl = "$wsBase/ws?orchestrationProtocol=$T3_ORCHESTRATION_PROTOCOL_VERSION"
            return T3Endpoints(httpBase, wsUrl)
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

    var state: T3ConnectionState = T3ConnectionState.DISCONNECTED
        private set(value) {
            field = value
            onStateChanged?.invoke(value)
        }

    var lastError: String = ""
        private set

    var onStateChanged: ((T3ConnectionState) -> Unit)? = null
    var onLog: ((String) -> Unit)? = null
    var onApprovalsChanged: (() -> Unit)? = null
    var onDecisionResult: ((DecisionResult) -> Unit)? = null

    private var transport: RpcTransport? = null
    private var reconnectJob: Job? = null
    private var manualDisconnect = false
    private var serverUrl = ""
    private var accessToken = ""
    private var allowInsecureLanHttp = false
    private var nextRpcId = 1L
    private var shellSubId: String? = null
    private var snapshotSeen = false
    private var syncedAt = 0L

    private val threads = LinkedHashMap<String, ThreadState>()
    private val details = HashMap<String, ApprovalDetail>()
    private val pendingRpcMeta = HashMap<String, RpcMeta>()
    private val inFlightProjection = HashMap<String, String>()
    private val projectionAttempts = HashMap<String, Int>()
    private val commandKeys = HashMap<String, CommandRecord>()
    private val inFlightRequests = HashMap<String, Long>()

    override fun isOnlineSynced(): Boolean = state == T3ConnectionState.ONLINE_SYNCED

    override fun setChangeListener(listener: (() -> Unit)?) {
        onApprovalsChanged = listener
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

        manualDisconnect = false
        serverUrl = url
        accessToken = bearer
        this.allowInsecureLanHttp = allowInsecureLanHttp
        reconnectJob?.cancel()
        reconnectJob = null
        closeTransport()
        resetProtocolState(clearThreads = true)
        return openTransport(endpoints)
    }

    private fun openTransport(endpoints: T3Endpoints): Boolean {
        state = T3ConnectionState.CONNECTING
        lastError = ""
        return try {
            val opened = transportFactory.open(
                endpoints.wsUrl,
                mapOf("Authorization" to "Bearer $accessToken"),
                object : RpcTransportListener {
                    override fun onOpen() {
                        state = T3ConnectionState.HANDSHAKING
                        onLog?.invoke("已连接 T3 服务端 (${endpoints.wsUrl})")
                        startShellSubscription()
                    }

                    override fun onText(text: String) {
                        handleText(text)
                    }

                    override fun onClosed(code: Int, reason: String) {
                        handleConnectionFailure(reason.ifBlank { "连接关闭 ($code)" })
                    }

                    override fun onFailure(error: Throwable) {
                        handleConnectionFailure(error.message ?: "WebSocket 连接失败")
                    }
                },
            )
            transport = opened
            true
        } catch (error: Exception) {
            handleConnectionFailure(error.message ?: "连接失败")
            false
        }
    }

    fun disconnect() {
        manualDisconnect = true
        reconnectJob?.cancel()
        reconnectJob = null
        closeTransport()
        pendingRpcMeta.clear()
        resetProtocolState(clearThreads = true)
        state = T3ConnectionState.DISCONNECTED
        lastError = ""
        onLog?.invoke("已手动断开 T3 连接")
        emitApprovals()
    }

    fun handleText(text: String) {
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
            "Ping" -> sendText("{\"_tag\":\"Pong\"}")
            "Defect" -> {
                val message = frame.optJSONObject("defect")?.optString("message")
                    ?.takeIf { it.isNotBlank() } ?: "T3 RPC 协议错误"
                handleConnectionFailure(message)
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
                syncedAt = now()
                state = T3ConnectionState.ONLINE_SYNCED
                return true
            }
            "thread.updated" -> {
                val thread = item.optJSONObject("thread") ?: return false
                upsertThread(thread)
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
        if (!pendingId.isNullOrEmpty()) details.remove(pendingId)
        inFlightProjection.remove(threadId)
        projectionAttempts.keys.removeIf { it.startsWith("$threadId:") }
        return threads.remove(threadId) != null
    }

    private fun upsertThread(thread: JSONObject) {
        val threadId = thread.optString("id")
        if (threadId.isEmpty()) return

        val previous = threads[threadId]
        val pendingObject = thread.optJSONObject("pendingRuntimeRequest")
        val pending = pendingObject?.let {
            PendingRequest(
                id = it.optString("id"),
                kind = it.optString("kind", "permission"),
                createdAtMs = parseIsoMillis(it.optString("createdAt")),
                userOnly = it.optBoolean("userOnly", false),
            )
        }

        val previousPendingId = previous?.pending?.id
        if (previousPendingId != null && previousPendingId != pending?.id) {
            details.remove(previousPendingId)
        }

        val title = thread.optString("title").takeIf { it.isNotEmpty() } ?: "未命名线程"
        threads[threadId] = ThreadState(threadId, title, pending)

        if (pending != null && pending.id.isNotEmpty() &&
            !details.containsKey(pending.id) &&
            inFlightProjection[threadId] != pending.id
        ) {
            fetchThreadProjection(threadId, pending.id)
        }
    }

    private fun fetchThreadProjection(threadId: String, requestId: String) {
        inFlightProjection[threadId] = requestId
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
                handleConnectionFailure(extractExitError(exit) ?: "T3 待批阅订阅已结束")
            }
            is RpcMeta.Projection -> {
                if (inFlightProjection[meta.threadId] == meta.requestId) {
                    inFlightProjection.remove(meta.threadId)
                }
                if (threads[meta.threadId]?.pending?.id != meta.requestId) return
                if (success) {
                    val value = exit?.optJSONObject("value")
                    val detail = value?.let { extractApprovalDetail(it, meta.requestId) }
                    if (detail != null) {
                        details[meta.requestId] = detail
                        projectionAttempts.remove(projectionKey(meta.threadId, meta.requestId))
                        emitApprovals()
                    }
                } else {
                    onLog?.invoke(extractExitError(exit) ?: "读取 T3 审批详情失败")
                    scheduleProjectionRetry(meta.threadId, meta.requestId)
                }
            }
            is RpcMeta.Dispatch -> {
                inFlightRequests.remove(meta.requestId)
                if (success) {
                    commandKeys[meta.key] = CommandRecord(commandKeys[meta.key]?.commandId ?: meta.key, now())
                    details.remove(meta.requestId)
                    val thread = threads[meta.threadId]
                    if (thread != null && thread.pending?.id == meta.requestId) {
                        threads[meta.threadId] = thread.copy(pending = null)
                    }
                    onDecisionResult?.invoke(
                        DecisionResult(
                            requestId = meta.requestId,
                            threadId = meta.threadId,
                            opId = meta.opId,
                            decision = meta.decision,
                            ok = true,
                            message = "已提交",
                        ),
                    )
                    emitApprovals()
                } else {
                    commandKeys.remove(meta.key)
                    onDecisionResult?.invoke(
                        DecisionResult(
                            requestId = meta.requestId,
                            threadId = meta.threadId,
                            opId = meta.opId,
                            decision = meta.decision,
                            ok = false,
                            message = extractExitError(exit) ?: "T3 拒绝了审批请求",
                        ),
                    )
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
            if (state == T3ConnectionState.DISCONNECTED || manualDisconnect) return@launch
            if (threads[threadId]?.pending?.id != requestId) return@launch
            if (details.containsKey(requestId)) return@launch
            if (inFlightProjection[threadId] == requestId) return@launch
            fetchThreadProjection(threadId, requestId)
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

        for ((name, list) in candidateLists) {
            for (index in 0 until list.length()) {
                val entry = list.optJSONObject(index) ?: continue
                val item = entry.optJSONObject("item") ?: entry
                if (item.optString("requestId") != requestId) continue
                if (name != "runtimeRequests" && item.optString("type") != "approval_request") continue
                return ApprovalDetail(
                    requestKind = item.optString("requestKind", "permission"),
                    prompt = item.optString("prompt").ifEmpty { item.optString("description") },
                    reason = item.optString("reason"),
                    userOnly = item.optBoolean("userOnly", false),
                )
            }
        }
        return null
    }

    override fun pendingApprovals(): List<PendingApproval> {
        val result = mutableListOf<PendingApproval>()
        for (thread in threads.values) {
            val pending = thread.pending ?: continue
            if (pending.id.isEmpty()) continue
            val detail = details[pending.id]
            val fallbackPrompt = if (pending.kind == "user_input") {
                "Agent 正在等待输入，请查看手机 T3"
            } else {
                "等待批阅 (${pending.kind.ifEmpty { "permission" }})"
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
                    userOnly = pending.userOnly || detail?.userOnly == true,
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
    ): String? {
        if (state != T3ConnectionState.ONLINE_SYNCED) return null
        if (decision !in ProtocolV2.VALID_WATCH_DECISIONS) return null
        if (requestId.isBlank() || threadId.isBlank() || opId.isBlank()) return null

        cleanupTtl()
        val key = "$requestId:$rev:$decision"
        val existing = commandKeys[key]
        if (existing != null && now() - existing.sentAt < COMMAND_TTL_MS) {
            return existing.commandId
        }
        if (inFlightRequests.containsKey(requestId)) return null

        val commandId = "band-${ProtocolV2.fnv1a64Hex(key)}"
        commandKeys[key] = CommandRecord(commandId, now())
        inFlightRequests[requestId] = now()

        val id = nextId()
        pendingRpcMeta[id] = RpcMeta.Dispatch(key, requestId, threadId, decision, opId)
        val payload = JSONObject()
            .put("type", "runtime-request.respond")
            .put("commandId", commandId)
            .put("threadId", threadId)
            .put("requestId", requestId)
            .put("decision", decision)
        sendText(buildRequest(id, "orchestration.dispatchCommand", payload))
        return commandId
    }

    private fun cleanupTtl() {
        val cutoff = now() - COMMAND_TTL_MS
        commandKeys.entries.removeIf { it.value.sentAt < cutoff }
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
        syncedAt = 0L
        shellSubId = null
        pendingRpcMeta.clear()
        inFlightProjection.clear()
        projectionAttempts.clear()
        commandKeys.clear()
        inFlightRequests.clear()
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

    private fun sendText(text: String) {
        val current = transport
        if (current == null) return
        try {
            current.send(text)
        } catch (error: Exception) {
            handleConnectionFailure("WS 发送失败: ${error.message}")
        }
    }

    private fun handleConnectionFailure(message: String) {
        closeTransport()
        pendingRpcMeta.clear()
        inFlightProjection.clear()
        resetProtocolState(clearThreads = true)
        lastError = message
        onLog?.invoke("T3 连接失败: $message")
        state = if (manualDisconnect) T3ConnectionState.DISCONNECTED else T3ConnectionState.RECONNECTING
        emitApprovals()
        if (!manualDisconnect && reconnectEnabled && serverUrl.isNotBlank() && accessToken.isNotBlank()) {
            scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        if (reconnectJob?.isActive == true) return
        var attempt = 0
        reconnectJob = scope.launch {
            while (!manualDisconnect && state != T3ConnectionState.ONLINE_SYNCED) {
                delay(reconnectDelayMs(attempt))
                attempt += 1
                if (manualDisconnect) break
                val endpoints = try {
                    normalizeEndpoints(serverUrl, allowInsecureLanHttp)
                } catch (error: Exception) {
                    lastError = error.message ?: "重连地址校验失败"
                    break
                }
                onLog?.invoke("尝试自动重连 T3…")
                if (openTransport(endpoints)) break
            }
        }
    }

    private fun closeTransport() {
        val current = transport
        transport = null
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
        onApprovalsChanged?.invoke()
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

    private fun parseIsoMillis(value: String): Long {
        if (value.isBlank()) return now()
        return try {
            Instant.parse(value).toEpochMilli()
        } catch (_: Exception) {
            try {
                OffsetDateTime.parse(value).toInstant().toEpochMilli()
            } catch (_: Exception) {
                now()
            }
        }
    }
}
