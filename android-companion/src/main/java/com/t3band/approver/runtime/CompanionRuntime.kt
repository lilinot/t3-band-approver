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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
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
        rpc.onApprovalsChanged = { notifyChanged() }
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

    fun decideFromPhone(requestId: String, decision: String): com.t3band.approver.t3.DecisionResult =
        if (initialized) {
            coordinator.decideFromPhone(requestId, decision)
        } else {
            com.t3band.approver.t3.DecisionResult(
                requestId, "", "", decision, false, "伴侣运行时尚未初始化"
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
        val changed = store.updateServerUrl(newUrl)
        if (changed) {
            if (rpc.state != T3ConnectionState.DISCONNECTED) rpc.disconnect()
            log("T3 地址已变更，旧 Token 已清除并断开连接")
            notifyChanged()
        }
        return changed
    }

    suspend fun exchangePairingCode(code: String): Result<T3RpcClient.PairingResult> =
        withContext(Dispatchers.IO) {
            try {
                val url = store.serverUrl
                if (url.isBlank()) throw IllegalStateException("请先填写 T3 地址")
                val result = T3RpcClient.exchangePairingCode(
                    serverUrl = url,
                    pairingCode = code,
                    allowInsecureLanHttp = store.allowInsecureLanHttp,
                )
                store.setAccessToken(result.accessToken)
                log("已换取并加密保存 Token（作用域: ${result.scope}）")
                notifyChanged()
                Result.success(result)
            } catch (error: Exception) {
                log("换取 Token 失败: ${error.message}")
                notifyChanged()
                Result.failure(error)
            }
        }

    fun clearToken() {
        if (!initialized) return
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
    private val tokenFieldPattern = Regex("(?i)(access_token\\s*[=:]\\s*\"?)[A-Za-z0-9._~+/=-]{8,}")
    private val longHexPattern = Regex("\\b[A-Fa-f0-9]{32,}\\b")

    fun mask(line: String): String {
        var masked = bearerPattern.replace(line, "\$1***")
        masked = tokenFieldPattern.replace(masked, "\$1***")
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
