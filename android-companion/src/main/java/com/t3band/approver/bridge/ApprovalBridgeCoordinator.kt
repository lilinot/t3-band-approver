package com.t3band.approver.bridge

import com.t3band.approver.policy.SafetyPolicy
import com.t3band.approver.protocol.ProtocolV2
import com.t3band.approver.t3.DecisionOutcome
import com.t3band.approver.t3.DecisionResult
import com.t3band.approver.t3.PendingApproval
import com.t3band.approver.t3.RevGuardEvaluation
import com.t3band.approver.t3.RevGuardResult
import com.t3band.approver.t3.T3ApprovalSource
import com.t3band.approver.wear.WatchTransport
import org.json.JSONObject

/**
 * Pure-JVM core that wires the T3 RPC source, the fail-closed safety policy,
 * Protocol V2 and the band transport together. Android only supplies the
 * source (T3RpcClient) and transport (XiaomiMiWearTransport); every decision
 * rule here is unit-testable without a device.
 *
 * Threading: mutable coordinator state is guarded by [lock], but the source is
 * always called *outside* that lock. That keeps the coordinator lock and the
 * RPC client lock from ever being taken in opposite orders.
 */
class ApprovalBridgeCoordinator(
    private val source: T3ApprovalSource,
    private val transport: WatchTransport,
    private val now: () -> Long = System::currentTimeMillis,
) {

    companion object {
        private const val OP_TTL_MS = 10 * 60 * 1000L
        // Well under the band's 60s staleness window: a watch sync that finds
        // no server frame for this long asks T3 to prove it is still alive.
        private const val SERVER_FRESHNESS_PROBE_MS = 10_000L
    }

    private data class CachedAck(val payload: String, val at: Long)

    private data class PendingWatchDecision(
        val nodeId: String,
        val compactId: String,
        val compactTid: String,
        val threadId: String,
        val requestId: String,
        val rev: String,
        val decision: String,
        val opId: String,
    )

    private val lock = Any()
    private val changeListener: () -> Unit = { onPendingChanged() }

    var boundNodeId: String? = null
        private set

    var boundNodeName: String = ""
        private set

    var dndEnabled: Boolean = false
    var notifyOnBand: Boolean = true

    var onLog: ((String) -> Unit)? = null
    var onDecisionResult: ((DecisionResult) -> Unit)? = null

    private var seq = 0L
    private var lastPushedSyncedAt = 0L
    private val opAcks = LinkedHashMap<String, CachedAck>()
    private val pendingWatchDecisions = LinkedHashMap<String, PendingWatchDecision>()
    private val pendingByRequest = HashMap<String, String>()
    private val pendingAliases = HashMap<String, String>()
    private var lastNotifiedSignature: Set<String> = emptySet()

    fun attach() {
        source.addChangeListener(changeListener)
        source.setDecisionListener { result -> onDecisionResult?.invoke(result) }
    }

    fun detach() {
        source.removeChangeListener(changeListener)
        source.setDecisionListener(null)
    }

    fun bindNode(nodeId: String, nodeName: String) {
        synchronized(lock) {
            boundNodeId = nodeId
            boundNodeName = nodeName
        }
    }

    fun isOnline(): Boolean = source.isOnlineSynced()

    fun currentApprovals(): List<PendingApproval> = source.pendingApprovals()

    /** Immutable revision the phone must echo back to prove it saw this state. */
    fun revisionOf(pending: PendingApproval): String =
        ProtocolV2.computeItemRevision(approvalItem(pending))

    /**
     * Canonical item shared by state packets and revision checks. The same
     * object must be produced on both paths so the band's `rev` verifies.
     */
    fun approvalItem(pending: PendingApproval): JSONObject {
        val item = JSONObject()
            .put("id", pending.requestId)
            .put("tid", pending.threadId)
            .put("requestKind", pending.requestKind)
            .put("prompt", pending.prompt)
            .put("reason", pending.reason)
            .put("threadTitle", pending.threadTitle)
            .put("userOnly", pending.userOnly)
            .put("detailReady", pending.detailReady)
            .put("ts", pending.createdAtMs)
        val assessment = SafetyPolicy.assess(item)
        item.put("risk", assessment.risk)
        item.put("allowWatchApprove", assessment.allowWatchApprove)
        item.put("riskNote", assessment.riskNote)
        item.put("truncated", assessment.truncated)
        return item
    }

    fun buildStatePacket(page: Int): JSONObject {
        val items = source.pendingApprovals().map { approvalItem(it) }
        val online = source.isOnlineSynced()
        // `syncedAt` is the last *server-confirmed* moment. Re-stamping it here
        // would hide an upstream outage behind our own liveness.
        val serverSyncedAt = if (online) source.lastServerSyncedAt() else 0L
        val packetSeq = synchronized(lock) {
            seq += 1
            seq
        }
        return ProtocolV2.buildStatePacket(
            online = online,
            syncedAt = serverSyncedAt,
            seq = packetSeq,
            items = items,
            page = page,
        )
    }

    fun pushState(page: Int = 1): Boolean = sendToBand(buildStatePacket(page))

    /**
     * Called when the T3 approval set changes. Proactively pushes a fresh page
     * unless the user enabled DND; identical sets are deduplicated.
     */
    fun onPendingChanged() {
        if (!notifyOnBand || dndEnabled) return
        // Include the revision so a detail becoming ready is pushed too, not
        // just a change in the set of request ids.
        val signature = source.pendingApprovals()
            .map { ProtocolV2.computeItemRevision(approvalItem(it)) }
            .toSet()
        // Server freshness alone is a reason to push: a Pong that confirms the
        // link must reach the band even when the approval set is unchanged.
        val serverSyncedAt = if (source.isOnlineSynced()) source.lastServerSyncedAt() else 0L
        val shouldPush = synchronized(lock) {
            if (signature == lastNotifiedSignature && serverSyncedAt == lastPushedSyncedAt) {
                false
            } else {
                lastNotifiedSignature = signature
                lastPushedSyncedAt = serverSyncedAt
                true
            }
        }
        if (shouldPush) pushState(1)
    }

    fun onWatchMessage(nodeId: String, payload: ByteArray) {
        val bound = synchronized(lock) { boundNodeId }
        if (bound == null || nodeId != bound) {
            // Strict device binding: unbound nodes are ignored.
            return
        }
        val parsed = ProtocolV2.parseWatchMessage(String(payload, Charsets.UTF_8))
        if (!parsed.ok) {
            onLog?.invoke("\u5ffd\u7565\u65e0\u6548\u624b\u73af\u6d88\u606f: ${parsed.error}")
            return
        }
        when (parsed.type) {
            "sync" -> {
                // A sync must not mint freshness: ask the server to prove it is
                // alive when the last confirmed frame is old, then report the
                // real value (the Pong triggers a follow-up push).
                if (source.isOnlineSynced()) source.pingServerIfStale(SERVER_FRESHNESS_PROBE_MS)
                pushState(1)
            }
            "page" -> pushState(parsed.page ?: 1)
            "ping" -> sendPong(parsed.n ?: 0.0)
            "decide" -> handleDecide(nodeId, parsed)
        }
    }

    private fun sendPong(n: Double) {
        sendToBand(ProtocolV2.buildPongPacket(n, now()))
    }

    private fun handleDecide(nodeId: String, message: ProtocolV2.WatchMessage) {
        val requestId = message.requestId ?: return
        val threadId = message.threadId ?: return
        val rev = message.rev ?: return
        val decision = message.decision ?: return
        val opId = message.opId ?: return

        cleanupOpAcks()
        val cached = synchronized(lock) { opAcks[opId] }
        if (cached != null) {
            sendRaw(cached.payload)
            return
        }

        // Duplicate while the original submission still awaits T3: never drop
        // it silently. A retransmission of the same opId is already wired to
        // that callback; a new opId is aliased so the completion ack also
        // resolves the duplicate's UI.
        val sameOpPending = synchronized(lock) { pendingWatchDecisions.containsKey(opId) }
        if (sameOpPending) {
            onLog?.invoke("\u5ba1\u6279\u63d0\u4ea4\u4ecd\u5728\u9014\uff0c\u5ffd\u7565\u91cd\u590d opId: $opId")
            return
        }

        val target = source.pendingApprovals().firstOrNull {
            ProtocolV2.compactKey(it.requestId) == requestId &&
                ProtocolV2.compactKey(it.threadId) == threadId
        }
        if (target == null) {
            cacheAndSend(
                opId,
                ProtocolV2.buildAckPacket(
                    id = requestId,
                    rev = rev,
                    opId = opId,
                    status = "expired",
                    msg = "\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728\u6216\u5df2\u8fc7\u671f",
                ),
            )
            return
        }

        val requestKey = requestKey(target.threadId, target.requestId)
        val aliased = synchronized(lock) {
            val existingOp = pendingByRequest[requestKey]
            if (existingOp == null || existingOp == opId) {
                false
            } else {
                pendingAliases[opId] = existingOp
                true
            }
        }
        if (aliased) {
            onLog?.invoke("\u5ba1\u6279\u5df2\u5728\u9014\uff0c\u91cd\u590d\u63d0\u4ea4\u5df2\u5173\u8054\u539f\u8bf7\u6c42: $opId")
            return
        }

        // One atomic step: freshest pending -> rev check -> permission check ->
        // in-flight registration -> RPC send. No window remains for a stale
        // decision to be dispatched after the item changed.
        val result = source.respondIfRevMatches(
            threadId = target.threadId,
            requestId = target.requestId,
            expectedRev = rev,
            decision = decision,
            opId = opId,
            evaluate = { pending ->
                val item = approvalItem(pending)
                val expected = ProtocolV2.computeItemRevision(item)
                var reject: String? = null
                if (expected != rev) {
                    // Let respondIfRevMatches report RevMismatch without
                    // stranding in-flight state for a command never dispatched.
                } else if (decision !in ProtocolV2.watchActsFor(item)) {
                    reject = if (pending.userOnly) {
                        "\u8bf7\u5728\u624b\u673a T3 \u5904\u7406\u6b64\u8bf7\u6c42"
                    } else {
                        "\u8be5\u64cd\u4f5c\u4e0d\u5141\u8bb8\u624b\u73af\u76f4\u63a5\u6279\u51c6"
                    }
                } else {
                    val registered = synchronized(lock) {
                        if (pendingByRequest.containsKey(requestKey)) {
                            false
                        } else {
                            pendingWatchDecisions[opId] = PendingWatchDecision(
                                nodeId = nodeId,
                                compactId = requestId,
                                compactTid = threadId,
                                threadId = pending.threadId,
                                requestId = pending.requestId,
                                rev = rev,
                                decision = decision,
                                opId = opId,
                            )
                            pendingByRequest[requestKey] = opId
                            true
                        }
                    }
                    if (!registered) {
                        reject = "\u8be5\u8bf7\u6c42\u5df2\u6709\u5ba1\u6279\u5728\u9014\uff0c\u8bf7\u7a0d\u5019"
                    }
                }
                RevGuardEvaluation(expected, reject)
            },
            onOutcome = { outcome -> resolveWatchDecision(opId, outcome) },
        )

        when (result) {
            RevGuardResult.NotFound -> cacheAndSend(
                opId,
                ProtocolV2.buildAckPacket(
                    id = requestId,
                    rev = rev,
                    opId = opId,
                    status = "expired",
                    msg = "\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728\u6216\u5df2\u8fc7\u671f",
                ),
            )
            RevGuardResult.RevMismatch -> cacheAndSend(
                opId,
                ProtocolV2.buildAckPacket(
                    id = requestId,
                    rev = rev,
                    opId = opId,
                    status = "expired",
                    msg = "\u5ba1\u6279\u5185\u5bb9\u5df2\u66f4\u65b0\uff0c\u8bf7\u5237\u65b0\u540e\u91cd\u8bd5",
                ),
            )
            is RevGuardResult.Rejected -> cacheAndSend(
                opId,
                ProtocolV2.buildAckPacket(
                    id = requestId,
                    rev = rev,
                    opId = opId,
                    status = "rejected",
                    msg = result.message,
                ),
            )
            RevGuardResult.Failed -> {
                val acked = synchronized(lock) { opAcks.containsKey(opId) }
                if (!acked && !resolveWatchDecision(opId, DecisionOutcome.FAILED)) {
                    cacheAndSend(
                        opId,
                        ProtocolV2.buildAckPacket(
                            id = requestId,
                            rev = rev,
                            opId = opId,
                            status = "failed",
                            msg = "T3 \u63d0\u4ea4\u5931\u8d25",
                        ),
                    )
                }
            }
            RevGuardResult.Dispatched, RevGuardResult.Busy -> Unit
        }
    }

    private fun resolveWatchDecision(opId: String, outcome: DecisionOutcome): Boolean {
        var decided: PendingWatchDecision? = null
        val aliases = mutableListOf<String>()
        synchronized(lock) {
            val pending = pendingWatchDecisions.remove(opId)
            if (pending != null) {
                pendingByRequest.remove(requestKey(pending.threadId, pending.requestId))
                val iterator = pendingAliases.entries.iterator()
                while (iterator.hasNext()) {
                    val entry = iterator.next()
                    if (entry.value == opId) {
                        aliases.add(entry.key)
                        iterator.remove()
                    }
                }
                decided = pending
            }
        }
        val pending = decided
        if (pending == null) return false
        val bound = synchronized(lock) { boundNodeId }
        if (pending.nodeId != bound) return true
        val status: String
        val msg: String
        when (outcome) {
            DecisionOutcome.APPLIED -> {
                status = "applied"
                msg = ""
            }
            DecisionOutcome.REJECTED -> {
                status = "rejected"
                msg = "T3 \u62d2\u7edd\u4e86\u5ba1\u6279\u8bf7\u6c42"
            }
            DecisionOutcome.EXPIRED -> {
                status = "expired"
                msg = "\u5ba1\u6279\u5df2\u8fc7\u671f\u6216\u8d85\u65f6"
            }
            DecisionOutcome.FAILED -> {
                status = "failed"
                msg = "T3 \u63d0\u4ea4\u5931\u8d25"
            }
        }
        cacheAndSend(
            opId,
            ProtocolV2.buildAckPacket(
                id = pending.compactId,
                rev = pending.rev,
                opId = opId,
                status = status,
                msg = msg,
            ),
        )
        for (alias in aliases) {
            cacheAndSend(
                alias,
                ProtocolV2.buildAckPacket(
                    id = pending.compactId,
                    rev = pending.rev,
                    opId = alias,
                    status = status,
                    msg = msg,
                ),
            )
        }
        return true
    }
    /**
     * Phone-side direct decision using the full, untruncated detail. The phone
     * is authoritative, so it is not limited by `allowWatchApprove`; acceptance
     * still requires ready detail, and the caller must prove the revision it
     * displayed is still current (TOCTOU guard).
     */
    fun decideFromPhone(
        threadId: String,
        requestId: String,
        expectedRev: String,
        decision: String,
    ): DecisionResult {
        if (decision !in ProtocolV2.VALID_WATCH_DECISIONS) {
            return DecisionResult(requestId, threadId, "", decision, false, "\u65e0\u6548\u7684\u5ba1\u6279\u51b3\u5b9a")
        }
        val opId = "phone-" + ProtocolV2.fnv1a64Hex("$threadId:$requestId:$expectedRev:$decision")
        var immediate: DecisionOutcome? = null
        // Revision check, detail readiness and the actual dispatch share the
        // source's critical section, so a concurrent snapshot can no longer
        // invalidate the decision between the check and the send.
        val result = source.respondIfRevMatches(
            threadId = threadId,
            requestId = requestId,
            expectedRev = expectedRev,
            decision = decision,
            opId = opId,
            evaluate = { pending ->
                var reject: String? = null
                if (decision == "accept" && !pending.detailReady) {
                    reject = "\u5ba1\u6279\u8be6\u60c5\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u5728\u624b\u673a\u7aef\u67e5\u770b"
                }
                RevGuardEvaluation(ProtocolV2.computeItemRevision(approvalItem(pending)), reject)
            },
            onOutcome = { outcome -> if (immediate == null) immediate = outcome },
        )
        return when (result) {
            RevGuardResult.NotFound ->
                DecisionResult(requestId, threadId, "", decision, false, "\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728")
            RevGuardResult.RevMismatch ->
                DecisionResult(requestId, threadId, "", decision, false, "\u8bf7\u6c42\u5df2\u53d8\u66f4\uff0c\u8bf7\u91cd\u65b0\u786e\u8ba4")
            is RevGuardResult.Rejected ->
                DecisionResult(requestId, threadId, "", decision, false, result.message)
            RevGuardResult.Failed ->
                DecisionResult(requestId, threadId, opId, decision, false, "T3 \u63d0\u4ea4\u5931\u8d25")
            RevGuardResult.Busy ->
                DecisionResult(requestId, threadId, opId, decision, false, "\u8be5\u8bf7\u6c42\u5df2\u6709\u5ba1\u6279\u5728\u9014")
            RevGuardResult.Dispatched -> when (immediate) {
                DecisionOutcome.APPLIED ->
                    DecisionResult(requestId, threadId, opId, decision, true, "\u5df2\u63d0\u4ea4")
                DecisionOutcome.REJECTED ->
                    DecisionResult(requestId, threadId, opId, decision, false, "T3 \u62d2\u7edd\u4e86\u5ba1\u6279\u8bf7\u6c42")
                DecisionOutcome.EXPIRED ->
                    DecisionResult(requestId, threadId, opId, decision, false, "\u5ba1\u6279\u5df2\u8fc7\u671f")
                DecisionOutcome.FAILED ->
                    DecisionResult(requestId, threadId, opId, decision, false, "T3 \u63d0\u4ea4\u5931\u8d25")
                null ->
                    DecisionResult(requestId, threadId, opId, decision, true, "\u5df2\u63d0\u4ea4\uff0c\u7b49\u5f85 T3 \u786e\u8ba4")
            }
        }
    }
    private fun requestKey(threadId: String, requestId: String): String =
        "$threadId\u0000$requestId"

    private fun cacheAndSend(opId: String, ack: JSONObject) {
        val payload = ProtocolV2.encodePacket(ack)
        synchronized(lock) {
            opAcks[opId] = CachedAck(payload, now())
        }
        sendRaw(payload)
    }

    private fun cleanupOpAcks() {
        val cutoff = now() - OP_TTL_MS
        synchronized(lock) {
            val iterator = opAcks.entries.iterator()
            while (iterator.hasNext()) {
                if (iterator.next().value.at < cutoff) iterator.remove()
            }
        }
    }

    private fun sendToBand(packet: JSONObject): Boolean = sendRaw(ProtocolV2.encodePacket(packet))

    private fun sendRaw(payload: String): Boolean {
        val node = synchronized(lock) { boundNodeId } ?: return false
        return transport.send(node, payload.toByteArray(Charsets.UTF_8))
    }
}
