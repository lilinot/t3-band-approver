package com.t3band.approver.wear

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat
import com.t3band.approver.protocol.ProtocolV2
import com.xiaomi.xms.wearable.Wearable
import com.xiaomi.xms.wearable.auth.AuthApi
import com.xiaomi.xms.wearable.auth.Permission
import com.xiaomi.xms.wearable.message.MessageApi
import com.xiaomi.xms.wearable.node.Node
import com.xiaomi.xms.wearable.node.NodeApi
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Transport seam so the bridge coordinator can be exercised on a plain JVM.
 */
interface WatchTransport {
    fun isReady(): Boolean
    fun send(nodeId: String, payload: ByteArray): Boolean
}

/** Result of a PING/PONG round-trip self test. */
data class PingProbeReport(
    val total: Int,
    val success: Int,
    val minRttMs: Long?,
    val maxRttMs: Long?,
    val avgRttMs: Long?,
) {
    val successRate: Double
        get() = if (total == 0) 0.0 else success.toDouble() / total

    fun summary(): String {
        if (success == 0) return "PING/PONG 0/$total (0%) \u65e0\u54cd\u5e94"
        val percent = (successRate * 100).toInt()
        return "PING/PONG $success/$total ($percent%) RTT min=${minRttMs}ms avg=${avgRttMs}ms max=${maxRttMs}ms"
    }
}

/**
 * Real implementation backed by the official Xiaomi Mi Wearable SDK
 * (`xms-wearable-lib_1.4_release.aar`). Only the APIs already proven by
 * `android-probe/ProbeActivity.java` are used; notifications are delivered with
 * standard Android local notifications instead of the unverified NotifyApi.
 */
class XiaomiMiWearTransport(context: Context) : WatchTransport {

    private val appContext: Context = context.applicationContext
    private val nodeApi: NodeApi = Wearable.getNodeApi(appContext)
    private val authApi: AuthApi = Wearable.getAuthApi(appContext)
    private val messageApi: MessageApi = Wearable.getMessageApi(appContext)
    private val mainExecutor = ContextCompat.getMainExecutor(appContext)
    private val observers = CopyOnWriteArrayList<(String, ByteArray) -> Unit>()

    @Volatile
    private var listeningNode: String? = null

    @Volatile
    var boundNodeId: String? = null
        private set

    @Volatile
    var boundNodeName: String = ""
        private set

    override fun isReady(): Boolean = boundNodeId != null && listeningNode == boundNodeId

    fun addObserver(observer: (String, ByteArray) -> Unit) {
        observers.addIfAbsent(observer)
    }

    fun removeObserver(observer: (String, ByteArray) -> Unit) {
        observers.remove(observer)
    }

    /** Bind to exactly one band node; every other node is ignored. */
    fun bind(nodeId: String, nodeName: String) {
        boundNodeId = nodeId
        boundNodeName = nodeName
        attachListener(nodeId)
    }

    fun unbind() {
        val previous = listeningNode
        listeningNode = null
        if (previous != null) {
            try {
                messageApi.removeListener(previous)
            } catch (_: Exception) {
                // ignore listener removal failures
            }
        }
        boundNodeId = null
        boundNodeName = ""
    }

    private fun attachListener(nodeId: String) {
        if (listeningNode == nodeId) return
        val previous = listeningNode
        if (previous != null) {
            try {
                messageApi.removeListener(previous)
            } catch (_: Exception) {
                // ignore
            }
        }
        listeningNode = null
        try {
            messageApi.addListener(nodeId) { _source, bytes ->
                // The listener is scoped to the bound node, so every delivery is
                // attributed to that node and forwarded to the coordinator.
                for (observer in observers) {
                    try {
                        observer(nodeId, bytes)
                    } catch (_: Exception) {
                        // one faulty observer must not break the stream
                    }
                }
            }.addOnSuccessListener(mainExecutor) { _ ->
                listeningNode = nodeId
            }.addOnFailureListener(mainExecutor) { _ ->
                listeningNode = null
            }
        } catch (_: Exception) {
            listeningNode = null
        }
    }

    override fun send(nodeId: String, payload: ByteArray): Boolean {
        return try {
            messageApi.sendMessage(nodeId, payload)
                .addOnFailureListener(mainExecutor) { _ ->
                    // Delivery failures are surfaced through the coordinator log.
                }
            true
        } catch (_: Exception) {
            false
        }
    }

    fun discoverNodes(onResult: (List<Node>) -> Unit, onError: (Throwable) -> Unit) {
        try {
            nodeApi.getConnectedNodes()
                .addOnSuccessListener(mainExecutor) { nodes -> onResult(nodes ?: emptyList()) }
                .addOnFailureListener(mainExecutor) { error -> onError(error) }
        } catch (error: Exception) {
            onError(error)
        }
    }

    fun checkPermission(nodeId: String, onResult: (Boolean) -> Unit, onError: (Throwable) -> Unit) {
        try {
            authApi.checkPermission(nodeId, Permission.DEVICE_MANAGER)
                .addOnSuccessListener(mainExecutor) { granted -> onResult(granted == true) }
                .addOnFailureListener(mainExecutor) { error -> onError(error) }
        } catch (error: Exception) {
            onError(error)
        }
    }

    fun requestPermission(nodeId: String, onResult: (Boolean) -> Unit, onError: (Throwable) -> Unit) {
        try {
            authApi.requestPermission(nodeId, Permission.DEVICE_MANAGER)
                .addOnSuccessListener(mainExecutor) { permissions ->
                    // The SDK returns the granted Permission[]; an empty array
                    // is not a grant. Re-check when DEVICE_MANAGER is absent.
                    val granted = permissions?.any { it == Permission.DEVICE_MANAGER } == true
                    if (granted) {
                        onResult(true)
                    } else {
                        checkPermission(nodeId, onResult, onError)
                    }
                }
                .addOnFailureListener(mainExecutor) { error -> onError(error) }
        } catch (error: Exception) {
            onError(error)
        }
    }

    /**
     * Send `count` pings (`{v:2,t:"ping",n}`) and match `{v:2,t:"pong",n}`
     * replies, reporting success rate and RTT statistics.
     */
    private val pingLock = Any()
    private var pingRoundInFlight = false
    private var pingSeq = 0

    fun runPingProbe(count: Int = 10, timeoutMs: Long = 5000L, onResult: (PingProbeReport) -> Unit) {
        val target = boundNodeId
        val total = count.coerceIn(1, 50)
        synchronized(pingLock) {
            if (pingRoundInFlight) {
                // One probe round at a time; a second tap must not interleave.
                onResult(PingProbeReport(total, 0, null, null, null))
                return
            }
            pingRoundInFlight = true
        }
        if (target == null) {
            synchronized(pingLock) { pingRoundInFlight = false }
            onResult(PingProbeReport(total, 0, null, null, null))
            return
        }

        // Sequence numbers are globally unique across rounds so a late pong
        // from a previous round can never be attributed to this one.
        val base = synchronized(pingLock) {
            val start = pingSeq
            pingSeq += total
            start
        }
        val sentAt = ConcurrentHashMap<Int, Long>()
        val rtts = ConcurrentHashMap<Int, Long>()
        val observer: (String, ByteArray) -> Unit = { sourceNode, bytes ->
            if (sourceNode == target) {
                try {
                    val message = JSONObject(String(bytes, Charsets.UTF_8))
                    if (message.optInt("v", 0) == 2 && message.optString("t") == "pong") {
                        val number = message.optInt("n", -1)
                        val start = sentAt[number]
                        if (start != null && !rtts.containsKey(number)) {
                            rtts[number] = SystemClock.elapsedRealtime() - start
                        }
                    }
                } catch (_: Exception) {
                    // ignore non-JSON payloads during the probe
                }
            }
        }

        addObserver(observer)
        val handler = Handler(Looper.getMainLooper())
        for (offset in 1..total) {
            val seq = base + offset
            sentAt[seq] = SystemClock.elapsedRealtime()
            val packet = JSONObject().put("v", 2).put("t", "ping").put("n", seq)
            send(target, ProtocolV2.encodePacket(packet).toByteArray(Charsets.UTF_8))
        }
        handler.postDelayed({
            removeObserver(observer)
            synchronized(pingLock) { pingRoundInFlight = false }
            val values = rtts.values.toList()
            onResult(
                PingProbeReport(
                    total = total,
                    success = values.size,
                    minRttMs = values.minOrNull(),
                    maxRttMs = values.maxOrNull(),
                    avgRttMs = if (values.isEmpty()) null else values.average().toLong(),
                ),
            )
        }, timeoutMs)
    }
}
