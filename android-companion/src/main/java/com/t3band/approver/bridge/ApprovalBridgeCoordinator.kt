package com.t3band.approver.bridge

import com.t3band.approver.policy.SafetyPolicy
import com.t3band.approver.protocol.ProtocolV2
import com.t3band.approver.t3.DecisionResult
import com.t3band.approver.t3.PendingApproval
import com.t3band.approver.t3.T3ApprovalSource
import com.t3band.approver.wear.WatchTransport
import org.json.JSONObject

/**
 * Pure-JVM core that wires the T3 RPC source, the fail-closed safety policy,
 * Protocol V2 and the band transport together. Android only supplies the
 * source (T3RpcClient) and transport (XiaomiMiWearTransport); every decision
 * rule here is unit-testable without a device.
 */
class ApprovalBridgeCoordinator(
    private val source: T3ApprovalSource,
    private val transport: WatchTransport,
    private val now: () -> Long = System::currentTimeMillis,
) {

    companion object {
        private const val OP_TTL_MS = 10 * 60 * 1000L
    }

    private data class CachedAck(val payload: String, val at: Long)

    var boundNodeId: String? = null
        private set

    var boundNodeName: String = ""
        private set

    var dndEnabled: Boolean = false
    var notifyOnBand: Boolean = true

    var onLog: ((String) -> Unit)? = null
    var onDecisionResult: ((DecisionResult) -> Unit)? = null

    private var seq = 0L
    private var syncedAt = 0L
    private val opAcks = LinkedHashMap<String, CachedAck>()
    private var lastNotifiedSignature: Set<String> = emptySet()

    fun attach() {
        source.setChangeListener { onPendingChanged() }
        source.setDecisionListener { result -> onDecisionResult?.invoke(result) }
    }

    fun detach() {
        source.setChangeListener(null)
        source.setDecisionListener(null)
    }

    fun bindNode(nodeId: String, nodeName: String) {
        boundNodeId = nodeId
        boundNodeName = nodeName
    }

    fun isOnline(): Boolean = source.isOnlineSynced()

    fun currentApprovals(): List<PendingApproval> = source.pendingApprovals()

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
        if (online) {
            if (syncedAt == 0L) syncedAt = now()
        } else {
            syncedAt = 0L
        }
        seq += 1
        return ProtocolV2.buildStatePacket(
            online = online,
            syncedAt = syncedAt,
            seq = seq,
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
        if (signature == lastNotifiedSignature) return
        lastNotifiedSignature = signature
        pushState(1)
    }

    fun onWatchMessage(nodeId: String, payload: ByteArray) {
        val bound = boundNodeId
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
            "sync" -> pushState(1)
            "page" -> pushState(parsed.page ?: 1)
            "ping" -> sendPong(parsed.n ?: 0.0)
            "decide" -> handleDecide(parsed)
        }
    }

    private fun sendPong(n: Double) {
        sendToBand(ProtocolV2.buildPongPacket(n, now()))
    }

    private fun handleDecide(message: ProtocolV2.WatchMessage) {
        val requestId = message.requestId ?: return
        val threadId = message.threadId ?: return
        val rev = message.rev ?: return
        val decision = message.decision ?: return
        val opId = message.opId ?: return

        cleanupOpAcks()
        val cached = opAcks[opId]
        if (cached != null) {
            sendRaw(cached.payload)
            return
        }

        val target = source.pendingApprovals().firstOrNull {
            ProtocolV2.compactKey(it.requestId) == requestId &&
                ProtocolV2.compactKey(it.threadId) == threadId
        }

        val ack: JSONObject = if (target == null) {
            ProtocolV2.buildAckPacket(
                id = requestId,
                rev = rev,
                opId = opId,
                status = "expired",
                msg = "\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728\u6216\u5df2\u8fc7\u671f",
            )
        } else {
            decideTarget(target, requestId, rev, decision, opId)
        }
        cacheAndSend(opId, ack)
    }

    private fun decideTarget(
        target: PendingApproval,
        requestId: String,
        rev: String,
        decision: String,
        opId: String,
    ): JSONObject {
        val item = approvalItem(target)
        val expectedRev = ProtocolV2.computeItemRevision(item)
        if (expectedRev != rev) {
            return ProtocolV2.buildAckPacket(
                id = requestId,
                rev = rev,
                opId = opId,
                status = "expired",
                msg = "\u5ba1\u6279\u5185\u5bb9\u5df2\u66f4\u65b0\uff0c\u8bf7\u5237\u65b0\u540e\u91cd\u8bd5",
            )
        }
        val acts = ProtocolV2.watchActsFor(item)
        if (decision !in acts) {
            return ProtocolV2.buildAckPacket(
                id = requestId,
                rev = rev,
                opId = opId,
                status = "rejected",
                msg = "\u8be5\u64cd\u4f5c\u4e0d\u5141\u8bb8\u624b\u73af\u76f4\u63a5\u6279\u51c6",
            )
        }
        val commandId = source.respond(target.requestId, target.threadId, decision, opId, rev)
        return if (commandId != null) {
            lastNotifiedSignature = lastNotifiedSignature - ProtocolV2.computeItemRevision(item)
            ProtocolV2.buildAckPacket(
                id = requestId,
                rev = rev,
                opId = opId,
                status = "applied",
                msg = "",
            )
        } else {
            ProtocolV2.buildAckPacket(
                id = requestId,
                rev = rev,
                opId = opId,
                status = "failed",
                msg = "T3 \u63d0\u4ea4\u5931\u8d25",
            )
        }
    }

    /**
     * Phone-side direct decision using the full, untruncated detail. The phone
     * is authoritative, so it is not limited by `allowWatchApprove`; acceptance
     * still requires ready detail to avoid blind approvals.
     */
    fun decideFromPhone(requestId: String, decision: String): DecisionResult {
        if (decision !in ProtocolV2.VALID_WATCH_DECISIONS) {
            return DecisionResult(requestId, "", "", decision, false, "\u65e0\u6548\u7684\u5ba1\u6279\u51b3\u5b9a")
        }
        val target = source.pendingApprovals().firstOrNull { it.requestId == requestId }
            ?: return DecisionResult(requestId, "", "", decision, false, "\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728")
        if (decision == "accept" && !target.detailReady) {
            return DecisionResult(requestId, target.threadId, "", decision, false, "\u5ba1\u6279\u8be6\u60c5\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u5728\u624b\u673a\u7aef\u67e5\u770b")
        }
        val item = approvalItem(target)
        val rev = ProtocolV2.computeItemRevision(item)
        val opId = "phone-" + ProtocolV2.fnv1a64Hex("$requestId:$rev:$decision")
        val commandId = source.respond(target.requestId, target.threadId, decision, opId, rev)
        return if (commandId != null) {
            lastNotifiedSignature = lastNotifiedSignature - ProtocolV2.computeItemRevision(item)
            DecisionResult(requestId, target.threadId, opId, decision, true, "\u5df2\u63d0\u4ea4")
        } else {
            DecisionResult(requestId, target.threadId, opId, decision, false, "T3 \u63d0\u4ea4\u5931\u8d25")
        }
    }

    private fun cacheAndSend(opId: String, ack: JSONObject) {
        val payload = ProtocolV2.encodePacket(ack)
        opAcks[opId] = CachedAck(payload, now())
        sendRaw(payload)
    }

    private fun cleanupOpAcks() {
        val cutoff = now() - OP_TTL_MS
        val iterator = opAcks.entries.iterator()
        while (iterator.hasNext()) {
            if (iterator.next().value.at < cutoff) iterator.remove()
        }
    }

    private fun sendToBand(packet: JSONObject): Boolean = sendRaw(ProtocolV2.encodePacket(packet))

    private fun sendRaw(payload: String): Boolean {
        val node = boundNodeId ?: return false
        return transport.send(node, payload.toByteArray(Charsets.UTF_8))
    }
}
