package com.t3band.approver.t3

enum class T3ConnectionState {
    DISCONNECTED,
    CONNECTING,
    HANDSHAKING,
    ONLINE_SYNCED,
    RECONNECTING,
}

data class PendingApproval(
    val requestId: String,
    val threadId: String,
    val threadTitle: String,
    val requestKind: String,
    val prompt: String,
    val reason: String,
    val detailReady: Boolean,
    val userOnly: Boolean,
    val createdAtMs: Long,
)

data class DecisionResult(
    val requestId: String,
    val threadId: String,
    val opId: String,
    val decision: String,
    val ok: Boolean,
    val message: String,
)

/**
 * Small seam so the coordinator and JVM tests never need a real WebSocket.
 */
interface T3ApprovalSource {
    fun isOnlineSynced(): Boolean
    fun pendingApprovals(): List<PendingApproval>
    fun respond(requestId: String, threadId: String, decision: String, opId: String, rev: String): String?
    fun setChangeListener(listener: (() -> Unit)?)
    fun setDecisionListener(listener: ((DecisionResult) -> Unit)?)
}

interface RpcTransport {
    fun send(text: String): Boolean
    fun close()
}

interface RpcTransportListener {
    fun onOpen()
    fun onText(text: String)
    fun onClosed(code: Int, reason: String)
    fun onFailure(error: Throwable)
}

interface RpcTransportFactory {
    fun open(url: String, headers: Map<String, String>, listener: RpcTransportListener): RpcTransport
}
