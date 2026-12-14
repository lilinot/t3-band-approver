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
 * Caller gate evaluated against the *freshest* pending approval inside the
 * source's critical section, so the revision check and the dispatch can never
 * be separated by a concurrent server update.
 */
data class RevGuardEvaluation(
    val rev: String,
    val rejectMessage: String? = null,
)

/** Result of [T3ApprovalSource.respondIfRevMatches]. */
sealed class RevGuardResult {
    /** Command accepted for delivery; the real outcome arrives via onOutcome. */
    object Dispatched : RevGuardResult()
    object NotFound : RevGuardResult()
    object RevMismatch : RevGuardResult()
    data class Rejected(val message: String) : RevGuardResult()
    object Busy : RevGuardResult()
    object Failed : RevGuardResult()
}

/**
 * Small seam so the coordinator and JVM tests never need a real WebSocket.
 */
interface T3ApprovalSource {
    fun isOnlineSynced(): Boolean
    fun pendingApprovals(): List<PendingApproval>

    /** Wall-clock ms of the last real T3 server frame, or 0 when unknown. */
    fun lastServerSyncedAt(): Long = 0L

    /** Probe the server when the last confirmed frame is older than [maxAgeMs]. */
    fun pingServerIfStale(maxAgeMs: Long) {}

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

    /**
     * Revision-guarded dispatch. Implementations should re-read the latest
     * pending approval, run [evaluate], compare the revision and send the RPC
     * inside one atomic critical section. The default below is a best-effort
     * fallback for test doubles; the production client overrides it atomically.
     */
    fun respondIfRevMatches(
        threadId: String,
        requestId: String,
        expectedRev: String,
        decision: String,
        opId: String,
        evaluate: (PendingApproval) -> RevGuardEvaluation,
        onOutcome: (DecisionOutcome) -> Unit,
    ): RevGuardResult {
        val target = pendingApprovals().firstOrNull {
            it.threadId == threadId && it.requestId == requestId
        } ?: return RevGuardResult.NotFound
        val evaluation = evaluate(target)
        if (evaluation.rev != expectedRev) return RevGuardResult.RevMismatch
        evaluation.rejectMessage?.let { return RevGuardResult.Rejected(it) }
        respond(target.requestId, target.threadId, decision, opId, expectedRev, onOutcome)
        return RevGuardResult.Dispatched
    }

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
