package com.t3band.approver

import com.t3band.approver.bridge.ApprovalBridgeCoordinator
import com.t3band.approver.protocol.ProtocolV2
import com.t3band.approver.t3.DecisionResult
import com.t3band.approver.t3.PendingApproval
import com.t3band.approver.t3.T3ApprovalSource
import com.t3band.approver.wear.WatchTransport
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM tests for the bridge decision rules: binding, revision checks,
 * expiry, forged decisions, pagination, opId dedupe and phone-side approval.
 */
class ApprovalBridgeCoordinatorTest {

    private class FakeSource : T3ApprovalSource {
        var online = false
        val pending = mutableListOf<PendingApproval>()
        val responses = mutableListOf<Response>()
        var respondResult: String? = "cmd-1"

        private var changeListener: (() -> Unit)? = null
        private var decisionListener: ((DecisionResult) -> Unit)? = null

        data class Response(
            val requestId: String,
            val threadId: String,
            val decision: String,
            val opId: String,
            val rev: String,
        )

        override fun isOnlineSynced(): Boolean = online

        override fun pendingApprovals(): List<PendingApproval> = pending.toList()

        override fun respond(
            requestId: String,
            threadId: String,
            decision: String,
            opId: String,
            rev: String,
        ): String? {
            responses.add(Response(requestId, threadId, decision, opId, rev))
            return respondResult
        }

        override fun setChangeListener(listener: (() -> Unit)?) {
            changeListener = listener
        }

        override fun setDecisionListener(listener: ((DecisionResult) -> Unit)?) {
            decisionListener = listener
        }

        fun notifyChanged() {
            changeListener?.invoke()
        }
    }

    private class FakeTransport : WatchTransport {
        val sent = mutableListOf<Pair<String, ByteArray>>()
        var ready = true

        override fun isReady(): Boolean = ready

        override fun send(nodeId: String, payload: ByteArray): Boolean {
            sent.add(nodeId to payload)
            return true
        }

        fun lastJson(): JSONObject = JSONObject(String(sent.last().second, Charsets.UTF_8))
    }

    // ------------------------------------------------------------------
    // Online / state
    // ------------------------------------------------------------------

    @Test
    fun onlineOnlyReflectsSourceSnapshot() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)

        assertFalse(coordinator.isOnline())
        assertFalse(coordinator.buildStatePacket(1).getBoolean("online"))

        source.online = true
        assertTrue(coordinator.isOnline())
        assertTrue(coordinator.buildStatePacket(1).getBoolean("online"))
    }

    // ------------------------------------------------------------------
    // Device binding
    // ------------------------------------------------------------------

    @Test
    fun messagesFromUnboundNodeAreIgnored() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-A", "Band A")

        coordinator.onWatchMessage("node-B", syncMessage())

        assertTrue(transport.sent.isEmpty())
    }

    @Test
    fun pingFromBoundNodeIsAnsweredWithPong() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")

        coordinator.onWatchMessage(
            "node-1",
            "{\"v\":2,\"t\":\"ping\",\"n\":7}".toByteArray(Charsets.UTF_8),
        )

        val pong = transport.lastJson()
        assertEquals("pong", pong.getString("t"))
        assertEquals(7, pong.getInt("n"))
        assertEquals("com.t3band.approver", pong.getString("app"))
    }

    // ------------------------------------------------------------------
    // Revision / expiry
    // ------------------------------------------------------------------

    @Test
    fun revisionMismatchIsReportedAsExpired() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        val request = pending()
        source.pending.add(request)

        coordinator.onWatchMessage("node-1", decideRaw(request, "accept", "op-1", "deadbeefdeadbeef"))

        assertEquals("ack", transport.lastJson().getString("t"))
        assertEquals("expired", transport.lastJson().getString("status"))
        assertTrue(source.responses.isEmpty())
    }

    @Test
    fun unknownRequestIsReportedAsExpired() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")

        coordinator.onWatchMessage(
            "node-1",
            decideRaw(pending(), "accept", "op-1", "deadbeefdeadbeef"),
        )

        assertEquals("expired", transport.lastJson().getString("status"))
        assertTrue(source.responses.isEmpty())
    }

    // ------------------------------------------------------------------
    // Forged / disallowed decisions
    // ------------------------------------------------------------------

    @Test
    fun forgedAcceptAlwaysIsIgnored() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        val request = pending()
        source.pending.add(request)
        val rev = ProtocolV2.computeItemRevision(coordinator.approvalItem(request))

        val forged = JSONObject()
            .put("v", 2)
            .put("t", "decide")
            .put("id", ProtocolV2.compactKey(request.requestId))
            .put("tid", ProtocolV2.compactKey(request.threadId))
            .put("rev", rev)
            .put("d", "acceptAlways")
            .put("opId", "op-forged")
            .toString()

        coordinator.onWatchMessage("node-1", forged.toByteArray(Charsets.UTF_8))

        assertTrue(transport.sent.isEmpty())
        assertTrue(source.responses.isEmpty())
    }

    @Test
    fun userOnlyRequestRejectsBandAccept() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        val request = pending(userOnly = true)
        source.pending.add(request)
        val rev = ProtocolV2.computeItemRevision(coordinator.approvalItem(request))

        coordinator.onWatchMessage("node-1", decideRaw(request, "accept", "op-1", rev))

        assertEquals("rejected", transport.lastJson().getString("status"))
        assertTrue(source.responses.isEmpty())
    }

    // ------------------------------------------------------------------
    // Pagination / opId dedupe
    // ------------------------------------------------------------------

    @Test
    fun paginationAndOpIdDedupe() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        repeat(10) { index ->
            source.pending.add(pending(requestId = "r$index", threadId = "t$index"))
        }

        coordinator.onWatchMessage("node-1", syncMessage())
        val page1 = transport.lastJson()
        assertEquals("state", page1.getString("t"))
        assertEquals(1, page1.getInt("page"))
        assertEquals(10, page1.getInt("total"))
        assertEquals(3, page1.getJSONArray("items").length())
        assertTrue(page1.getBoolean("hasMore"))

        coordinator.onWatchMessage("node-1", pageMessage(2))
        val page2 = transport.lastJson()
        assertEquals(2, page2.getInt("page"))
        assertEquals(3, page2.getJSONArray("items").length())

        val target = source.pending[0]
        val rev = ProtocolV2.computeItemRevision(coordinator.approvalItem(target))
        coordinator.onWatchMessage("node-1", decideRaw(target, "accept", "op-dup", rev))
        coordinator.onWatchMessage("node-1", decideRaw(target, "accept", "op-dup", rev))

        assertEquals(1, source.responses.size)
        assertEquals("applied", transport.lastJson().getString("status"))
    }

    // ------------------------------------------------------------------
    // Phone-side approval
    // ------------------------------------------------------------------

    @Test
    fun phoneCanApproveFullDetailDirectly() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        val request = pending()
        source.pending.add(request)

        val result = coordinator.decideFromPhone(request.requestId, "accept")

        assertTrue(result.ok)
        assertEquals(1, source.responses.size)
        assertEquals("accept", source.responses[0].decision)
    }

    @Test
    fun phoneCannotBlindApproveWhenDetailIsNotReady() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        val request = pending(requestId = "r2", threadId = "t2", detailReady = false)
        source.pending.add(request)

        val result = coordinator.decideFromPhone("r2", "accept")

        assertFalse(result.ok)
        assertTrue(source.responses.isEmpty())
    }

    // ------------------------------------------------------------------
    // DND
    // ------------------------------------------------------------------

    @Test
    fun dndSuppressesProactivePush() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        coordinator.attach()
        coordinator.dndEnabled = true

        source.pending.add(pending())
        source.notifyChanged()
        assertTrue(transport.sent.isEmpty())

        coordinator.dndEnabled = false
        source.notifyChanged()
        assertEquals(1, transport.sent.size)
        assertEquals("state", transport.lastJson().getString("t"))
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private fun pending(
        requestId: String = "r1",
        threadId: String = "t1",
        prompt: String = "git status",
        requestKind: String = "command",
        detailReady: Boolean = true,
        userOnly: Boolean = false,
        reason: String = "",
    ): PendingApproval = PendingApproval(
        requestId = requestId,
        threadId = threadId,
        threadTitle = "Unit Tests",
        requestKind = requestKind,
        prompt = prompt,
        reason = reason,
        detailReady = detailReady,
        userOnly = userOnly,
        createdAtMs = 1_800_000_000_000L,
    )

    private fun decideRaw(
        request: PendingApproval,
        decision: String,
        opId: String,
        rev: String,
    ): ByteArray = JSONObject()
        .put("v", 2)
        .put("t", "decide")
        .put("id", ProtocolV2.compactKey(request.requestId))
        .put("tid", ProtocolV2.compactKey(request.threadId))
        .put("rev", rev)
        .put("d", decision)
        .put("opId", opId)
        .toString()
        .toByteArray(Charsets.UTF_8)

    private fun syncMessage(): ByteArray =
        "{\"v\":2,\"t\":\"sync\"}".toByteArray(Charsets.UTF_8)

    private fun pageMessage(page: Int): ByteArray =
        "{\"v\":2,\"t\":\"page\",\"page\":$page}".toByteArray(Charsets.UTF_8)
}
