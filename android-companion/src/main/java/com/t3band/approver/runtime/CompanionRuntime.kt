package com.t3band.approver.runtime

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.t3band.approver.bridge.ApprovalBridgeCoordinator
import com.t3band.approver.storage.SecureConfigStore
import com.t3band.approver.t3.OkHttpRpcTransportFactory
import com.t3band.approver.t3.PendingApproval
import com.t3band.approver.t3.T3ConnectionState
import com.t3band.approver.t3.T3RpcClient
import com.t3band.approver.wear.PingProbeReport
import com.t3band.approver.wear.XiaomiMiWearTransport
import com.xiaomi.xms.wearable.node.Node
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import java.util.ArrayDeque
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Process-wide companion runtime.
 *
 * A single instance owns the T3 RPC client, the Xiaomi band transport, the
 * approval coordinator and the encrypted configuration store. Activities and
 * the foreground service attach listeners to it, so rotation or an Activity
 * recreation never tears down an established T3 connection.
 */
object CompanionRuntime {

    interface Listener {
        fun onStateChanged()
        fun onLogAppended(line: String)
    }

    private const val MAX_LOG_LINES = 300

    private val mainHandler = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArrayList<Listener>()
    private val logs = ArrayDeque<String>()

    @Volatile
    private var initialized = false

    /**
     * Independently tracked foreground-service state. The Stop button must stay
     * enabled for as long as the service is alive, even if the T3 socket is
     * momentarily down.
     */
    @Volatile
    var isServiceRunning: Boolean = false

    /** The pairing exchange currently in flight, cancelled on config changes. */
    @Volatile
    private var pairingJob: Job? = null

    /**
     * Pairing runs on its own supervisor scope so cancelling a pairing never
     * cancels the caller's UI coroutine (and vice versa).
     */
    private val pairingScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    lateinit var store: SecureConfigStore
        private set

    lateinit var rpc: T3RpcClient
        private set

    lateinit var wear: XiaomiMiWearTransport
        private set

    lateinit var coordinator: ApprovalBridgeCoordinator
        private set

    @Synchronized
    fun init(context: Context) {
        if (initialized) return
        val app = context.applicationContext
        store = SecureConfigStore(app)
        wear = XiaomiMiWearTransport(app)
        rpc = T3RpcClient(OkHttpRpcTransportFactory())
        coordinator = ApprovalBridgeCoordinator(rpc, wear)

        rpc.onLog = { line -> log(line) }
        rpc.onStateChanged = { state ->
            log("T3 状态: ${stateLabel(state)}")
            notifyChanged()
        }
        rpc.addChangeListener { notifyChanged() }
        rpc.onDecisionResult = { result ->
            log("T3 审批回执: ${result.message}")
            notifyChanged()
        }

        coordinator.onLog = { line -> log(line) }
        coordinator.onDecisionResult = { result ->
            log("手环审批回执: ${result.message}")
            notifyChanged()
        }
        coordinator.dndEnabled = store.dndEnabled
        coordinator.notifyOnBand = store.notifyOnBand

        wear.addObserver { nodeId, bytes -> coordinator.onWatchMessage(nodeId, bytes) }
        coordinator.attach()

        if (store.boundNodeId.isNotBlank()) {
            wear.bind(store.boundNodeId, store.boundNodeName)
            coordinator.bindNode(store.boundNodeId, store.boundNodeName)
            log("已恢复绑定的手环: ${store.boundNodeName} (${store.boundNodeId})")
        }

        initialized = true
        log("伴侣运行时已初始化")
    }

    fun isInitialized(): Boolean = initialized

    fun addListener(listener: Listener) {
        listeners.addIfAbsent(listener)
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    // ------------------------------------------------------------------
    // Connection lifecycle
    // ------------------------------------------------------------------

    fun start(): Boolean {
        if (!initialized) return false
        val url = store.serverUrl
        val token = store.accessToken()
        if (url.isBlank()) {
            log("未配置 T3 地址，无法启动连接")
            notifyChanged()
            return false
        }
        if (token.isNullOrBlank()) {
            log("未保存 Token，请先用一次性配对码换取")
            notifyChanged()
            return false
        }
        val started = rpc.connect(url, token, store.allowInsecureLanHttp)
        log(if (started) "正在连接 T3…" else "启动连接失败: ${rpc.lastError}")
        notifyChanged()
        return started
    }

    fun stop() {
        if (!initialized) return
        rpc.disconnect()
        log("已断开 T3 连接")
        notifyChanged()
    }

    fun isRunning(): Boolean = initialized && rpc.state != T3ConnectionState.DISCONNECTED

    fun t3State(): T3ConnectionState = if (initialized) rpc.state else T3ConnectionState.DISCONNECTED

    fun t3StateLabel(): String = stateLabel(t3State())

    fun stateLabel(state: T3ConnectionState): String = when (state) {
        T3ConnectionState.DISCONNECTED -> "未连接"
        T3ConnectionState.CONNECTING -> "连接中…"
        T3ConnectionState.HANDSHAKING -> "握手中…"
        T3ConnectionState.ONLINE_SYNCED -> "已同步"
        T3ConnectionState.RECONNECTING -> "重连中…"
    }

    // ------------------------------------------------------------------
    // Approvals
    // ------------------------------------------------------------------

    fun pendingApprovals(): List<PendingApproval> =
        if (initialized) coordinator.currentApprovals() else emptyList()

    fun revisionOf(pending: PendingApproval): String =
        if (initialized) coordinator.revisionOf(pending) else ""

    fun decideFromPhone(
        threadId: String,
        requestId: String,
        expectedRev: String,
        decision: String,
    ): com.t3band.approver.t3.DecisionResult =
        if (initialized) {
            coordinator.decideFromPhone(threadId, requestId, expectedRev, decision)
        } else {
            com.t3band.approver.t3.DecisionResult(
                requestId, threadId, "", decision, false, "伴侣运行时尚未初始化"
            )
        }

    // ------------------------------------------------------------------
    // Pairing / configuration
    // ------------------------------------------------------------------

    /**
     * Persist the server URL. If the normalized endpoint changes the stored
     * token is cleared, so a token minted for one host is never replayed
     * against another.
     */
    fun updateServerUrl(newUrl: String): Boolean {
        if (!initialized) return false
        // Any in-flight pairing result is now stale; cancel it immediately.
        pairingJob?.cancel()
        pairingJob = null
        val changed = store.updateServerUrl(newUrl)
        if (changed) {
            if (rpc.state != T3ConnectionState.DISCONNECTED) rpc.disconnect()
            log("T3 地址已变更，旧 Token 已清除并断开连接")
            notifyChanged()
        }
        return changed
    }

    suspend fun exchangePairingCode(code: String): Result<T3RpcClient.PairingResult> {
        if (!initialized) {
            return Result.failure(IllegalStateException("\u4f34\u4fa3\u8fd0\u884c\u65f6\u5c1a\u672a\u521d\u59cb\u5316"))
        }
        // Snapshot the endpoint + version before the network round-trip so the
        // result can be rejected atomically if the URL changes meanwhile.
        val urlSnapshot = store.serverUrl
        val versionSnapshot = store.configVersion
        val allowInsecure = store.allowInsecureLanHttp
        if (urlSnapshot.isBlank()) {
            return Result.failure(IllegalStateException("\u8bf7\u5148\u586b\u5199 T3 \u5730\u5740"))
        }
        // The exchange runs on a runtime-owned supervisor scope, not the
        // caller's Job: cancelling a pairing (config change) can no longer
        // cancel MainActivity's UI coroutine, and cancelling the UI cannot
        // abort a token exchange that is already saving its result.
        pairingJob?.cancel()
        val job = pairingScope.async {
            try {
                val result = T3RpcClient.exchangePairingCode(
                    serverUrl = urlSnapshot,
                    pairingCode = code,
                    allowInsecureLanHttp = allowInsecure,
                )
                val saved = store.setAccessTokenIfVersionMatches(
                    urlSnapshot,
                    versionSnapshot,
                    result.accessToken,
                )
                if (!saved) {
                    log("\u914d\u5bf9\u7ed3\u679c\u5df2\u4f5c\u5e9f\uff1aT3 \u5730\u5740\u6216\u914d\u7f6e\u5728\u914d\u5bf9\u671f\u95f4\u53d1\u751f\u53d8\u5316")
                    notifyChanged()
                    return@async Result.failure(
                        IllegalStateException("T3 \u5730\u5740\u5df2\u53d8\u66f4\uff0c\u914d\u5bf9\u7ed3\u679c\u5df2\u4f5c\u5e9f\uff0c\u8bf7\u91cd\u65b0\u914d\u5bf9"),
                    )
                }
                log("\u5df2\u6362\u53d6\u5e76\u52a0\u5bc6\u4fdd\u5b58 Token\uff08\u4f5c\u7528\u57df: ${result.scope}\uff09")
                notifyChanged()
                Result.success(result)
            } catch (error: CancellationException) {
                log("\u914d\u5bf9\u5df2\u53d6\u6d88")
                notifyChanged()
                throw error
            } catch (error: Exception) {
                log("\u6362\u53d6 Token \u5931\u8d25: ${error.message}")
                notifyChanged()
                Result.failure(error)
            }
        }
        pairingJob = job
        return try {
            job.await()
        } catch (error: CancellationException) {
            if (job.isCancelled) {
                // Only the pairing itself was cancelled; the caller stays alive.
                Result.failure(IllegalStateException("\u914d\u5bf9\u5df2\u53d6\u6d88"))
            } else {
                throw error
            }
        } finally {
            if (pairingJob === job) pairingJob = null
        }
    }
    fun clearToken() {
        if (!initialized) return
        pairingJob?.cancel()
        pairingJob = null
        store.clearToken()
        if (rpc.state != T3ConnectionState.DISCONNECTED) rpc.disconnect()
        log("已清除本地 Token")
        notifyChanged()
    }

    fun applyDnd(enabled: Boolean) {
        if (!initialized) return
        store.dndEnabled = enabled
        coordinator.dndEnabled = enabled
        log(if (enabled) "已开启免打扰，手环不再主动推送" else "已关闭免打扰")
        notifyChanged()
    }

    fun applyNotifyOnBand(enabled: Boolean) {
        if (!initialized) return
        store.notifyOnBand = enabled
        coordinator.notifyOnBand = enabled
        log(if (enabled) "已开启手环通知" else "已关闭手环通知")
        notifyChanged()
    }

    // ------------------------------------------------------------------
    // Band binding and diagnostics
    // ------------------------------------------------------------------

    fun bindNode(nodeId: String, nodeName: String) {
        if (!initialized) return
        store.saveBoundNode(nodeId, nodeName)
        wear.bind(nodeId, nodeName)
        coordinator.bindNode(nodeId, nodeName)
        log("已绑定手环: $nodeName ($nodeId)")
        notifyChanged()
    }

    fun queryNodes(onResult: (List<Node>) -> Unit, onError: (Throwable) -> Unit) {
        if (!initialized) {
            onError(IllegalStateException("伴侣运行时尚未初始化"))
            return
        }
        wear.discoverNodes(onResult, onError)
    }

    fun checkPermission(nodeId: String, onResult: (Boolean) -> Unit, onError: (Throwable) -> Unit) {
        if (!initialized) {
            onError(IllegalStateException("伴侣运行时尚未初始化"))
            return
        }
        wear.checkPermission(nodeId, onResult, onError)
    }

    fun requestPermission(nodeId: String, onResult: (Boolean) -> Unit, onError: (Throwable) -> Unit) {
        if (!initialized) {
            onError(IllegalStateException("伴侣运行时尚未初始化"))
            return
        }
        wear.requestPermission(nodeId, onResult, onError)
    }

    fun pingProbe(count: Int = 10, onResult: (PingProbeReport) -> Unit) {
        if (!initialized) {
            onResult(PingProbeReport(count, 0, null, null, null))
            return
        }
        wear.runPingProbe(count) { report ->
            log(report.summary())
            notifyChanged()
            onResult(report)
        }
    }

    // ------------------------------------------------------------------
    // Masked log buffer
    // ------------------------------------------------------------------

    private val bearerPattern = Regex("(?i)(bearer\\s+)[A-Za-z0-9._~+/=-]{8,}")
    private val tokenFieldPattern = Regex("(?i)((?:access_)?token\\s*[=:]\\s*\"?)[A-Za-z0-9._~+/=-]{8,}")
    private val jsonTokenPattern = Regex("(?i)(\"(?:access_)?token\"\\s*:\\s*\")[^\"]{4,}")
    private val pairingCodePattern = Regex("(?i)(pairing[_ ]?code\\s*[=:]\\s*\"?)[A-Za-z0-9._~+/=-]{6,}")
    private val urlCredentialPattern = Regex("(?i)(://)[^/@\\s]+@")
    private val longHexPattern = Regex("\\b[A-Fa-f0-9]{32,}\\b")

    fun mask(line: String): String {
        var masked = bearerPattern.replace(line, "\$1***")
        masked = tokenFieldPattern.replace(masked, "\$1***")
        masked = jsonTokenPattern.replace(masked, "\$1***")
        masked = pairingCodePattern.replace(masked, "\$1***")
        masked = urlCredentialPattern.replace(masked, "\$1***@")
        masked = longHexPattern.replace(masked, "***")
        return masked
    }

    fun log(line: String) {
        val masked = mask(line)
        synchronized(logs) {
            logs.addLast(masked)
            while (logs.size > MAX_LOG_LINES) logs.removeFirst()
        }
        mainHandler.post {
            for (listener in listeners) {
                try {
                    listener.onLogAppended(masked)
                } catch (_: Exception) {
                    // a broken UI listener must never break the runtime
                }
            }
        }
    }

    fun logSnapshot(): List<String> = synchronized(logs) { logs.toList() }

    fun clearLogs() {
        synchronized(logs) { logs.clear() }
    }

    private fun notifyChanged() {
        mainHandler.post {
            for (listener in listeners) {
                try {
                    listener.onStateChanged()
                } catch (_: Exception) {
                    // ignore listener failures
                }
            }
        }
    }
}
