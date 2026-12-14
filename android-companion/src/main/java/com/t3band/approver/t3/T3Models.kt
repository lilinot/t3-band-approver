package com.t3band.approver.t3

enum class T3ConnectionState {
    DISCONNECTED,
    CONNECTING,
    HANDSHAKING,
    ONLINE_SYNCED,
    RECONNECTING,
}

/**
 * Real outcome of a T3 approval dispatch, resolved only once the server answers.
 *
 * The wrist ack must never claim `applied` before [APPLIED] is actually seen:
 * sending a command is not the same as T3 accepting it.
 */
enum class DecisionOutcome {
    APPLIED,
    REJECTED,
    EXPIRED,
    FAILED,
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

    /**
     * Dispatch a decision and report the server's real outcome asynchronously.
     * Implementations must invoke [onOutcome] exactly once, and must never
     * report [DecisionOutcome.APPLIED] until T3 confirms `Exit.Success`.
     */
    fun respond(
        requestId: String,
        threadId: String,
        decision: String,
        opId: String,
        rev: String,
        onOutcome: (DecisionOutcome) -> Unit,
    )

    /** Multi-subscriber: never replace another component's listener. */
    fun addChangeListener(listener: () -> Unit)
    fun removeChangeListener(listener: () -> Unit)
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