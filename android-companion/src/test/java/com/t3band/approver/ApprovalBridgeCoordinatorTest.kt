package com.t3band.approver

import com.t3band.approver.bridge.ApprovalBridgeCoordinator
import com.t3band.approver.protocol.ProtocolV2
import com.t3band.approver.t3.DecisionOutcome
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
        /** When set, `respond` resolves synchronously (e.g. send=false / offline). */
        var immediateOutcome: DecisionOutcome? = null
        /** When true, `respond` fails the command like a dropped connection. */
        var failDispatch = false

        private val changeListeners = mutableListOf<() -> Unit>()
        private val outstanding = mutableListOf<(DecisionOutcome) -> Unit>()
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

        var serverSyncedAt = 0L
        var lastPingMaxAge: Long? = null

        override fun lastServerSyncedAt(): Long = serverSyncedAt

        override fun pingServerIfStale(maxAgeMs: Long) {
            lastPingMaxAge = maxAgeMs
        }

        override fun respond(
            requestId: String,
            threadId: String,
            decision: String,
            opId: String,
            rev: String,
            onOutcome: (DecisionOutcome) -> Unit,
        ) {
            responses.add(Response(requestId, threadId, decision, opId, rev))
            val immediate = if (failDispatch) DecisionOutcome.FAILED else immediateOutcome
            if (immediate != null) onOutcome(immediate) else outstanding.add(onOutcome)
        }

        override fun addChangeListener(listener: () -> Unit) {
            changeListeners.add(listener)
        }

        override fun removeChangeListener(listener: () -> Unit) {
            changeListeners.remove(listener)
        }

        override fun setDecisionListener(listener: ((DecisionResult) -> Unit)?) {
            decisionListener = listener
        }

        fun notifyChanged() {
            changeListeners.toList().forEach { it() }
        }

        /** Resolve every in-flight dispatch with the server's real outcome. */
        fun emitOutcome(outcome: DecisionOutcome) {
            val callbacks = outstanding.toList()
            outstanding.clear()
            callbacks.forEach { it(outcome) }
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
        // Dispatching is not confirmation: no ack may claim applied yet.
        assertTrue(
            "no ack before T3 confirms",
            transport.sent.none { JSONObject(String(it.second, Charsets.UTF_8)).optString("t") == "ack" },
        )

        source.emitOutcome(DecisionOutcome.APPLIED)
        val ack = transport.lastJson()
        assertEquals("ack", ack.getString("t"))
        assertEquals("applied", ack.getString("status"))
        assertEquals("op-dup", ack.getString("opId"))

        // A replayed opId is served from the ack cache, not re-dispatched.
        coordinator.onWatchMessage("node-1", decideRaw(target, "accept", "op-dup", rev))
        assertEquals(1, source.responses.size)
        assertEquals("applied", transport.lastJson().getString("status"))
    }

    @Test
    fun failureOutcomesReachTheBandAsFailedRejectedExpired() {
        val cases = listOf(
            DecisionOutcome.FAILED to "failed",
            DecisionOutcome.REJECTED to "rejected",
            DecisionOutcome.EXPIRED to "expired",
        )
        for ((outcome, expected) in cases) {
            val source = FakeSource()
            val transport = FakeTransport()
            val coordinator = ApprovalBridgeCoordinator(source, transport)
            coordinator.bindNode("node-1", "Band")
            val request = pending()
            source.pending.add(request)
            val rev = ProtocolV2.computeItemRevision(coordinator.approvalItem(request))

            coordinator.onWatchMessage("node-1", decideRaw(request, "accept", "op-$expected", rev))
            assertTrue(
                "$outcome must not ack applied before resolution",
                transport.sent.none { JSONObject(String(it.second, Charsets.UTF_8)).optString("t") == "ack" },
            )
            source.emitOutcome(outcome)

            val ack = transport.lastJson()
            assertEquals("ack", ack.getString("t"))
            assertEquals(expected, ack.getString("status"))
        }
    }

    @Test
    fun droppedDispatchIsReportedAsFailed() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        val request = pending()
        source.pending.add(request)
        source.failDispatch = true
        val rev = ProtocolV2.computeItemRevision(coordinator.approvalItem(request))

        coordinator.onWatchMessage("node-1", decideRaw(request, "accept", "op-drop", rev))

        val ack = transport.lastJson()
        assertEquals("ack", ack.getString("t"))
        assertEquals("failed", ack.getString("status"))
        assertTrue(
            transport.sent.none { JSONObject(String(it.second, Charsets.UTF_8)).optString("status") == "applied" },
        )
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
        val rev = coordinator.revisionOf(request)

        val result = coordinator.decideFromPhone(request.threadId, request.requestId, rev, "accept")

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
        val rev = coordinator.revisionOf(request)

        val result = coordinator.decideFromPhone("t2", "r2", rev, "accept")

        assertFalse(result.ok)
        assertTrue(source.responses.isEmpty())
    }

    @Test
    fun phoneStaleRevisionIsRejectedWithReloadHint() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        val request = pending()
        source.pending.add(request)

        val result = coordinator.decideFromPhone("t1", "r1", "deadbeefdeadbeef", "accept")

        assertFalse(result.ok)
        assertTrue(result.message.contains("请求已变更"))
        assertTrue(source.responses.isEmpty())
    }

    @Test
    fun phoneSynchronousFailureIsSurfaced() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        val request = pending()
        source.pending.add(request)
        source.immediateOutcome = DecisionOutcome.FAILED

        val result = coordinator.decideFromPhone("t1", "r1", coordinator.revisionOf(request), "accept")

        assertFalse(result.ok)
        assertEquals(1, source.responses.size)
    }

    @Test
    fun sameRequestIdOnTwoThreadsStaysIsolated() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        val onA = pending(requestId = "dup", threadId = "ta")
        val onB = pending(requestId = "dup", threadId = "tb")
        source.pending.add(onA)
        source.pending.add(onB)

        // Both composite keys surface independently.
        assertEquals(2, coordinator.currentApprovals().size)

        val result = coordinator.decideFromPhone("ta", "dup", coordinator.revisionOf(onA), "accept")

        assertTrue(result.ok)
        assertEquals(1, source.responses.size)
        assertEquals("ta", source.responses[0].threadId)
        assertEquals("dup", source.responses[0].requestId)
    }

    // ------------------------------------------------------------------
    // syncedAt freshness
    // ------------------------------------------------------------------

    @Test
    fun syncedAtReflectsOnlyRealServerFrames() {
        val source = FakeSource()
        val transport = FakeTransport()
        val clock = longArrayOf(1_000_000L)
        val coordinator = ApprovalBridgeCoordinator(source, transport) { clock[0] }
        source.online = true
        source.serverSyncedAt = 1_000_000L

        assertEquals(1_000_000L, coordinator.buildStatePacket(1).getLong("syncedAt"))

        // Rebuilding locally must not mint freshness while the upstream is
        // quiet, otherwise an outage is hidden behind our own liveness.
        clock[0] += 61_000L
        assertEquals(1_000_000L, coordinator.buildStatePacket(1).getLong("syncedAt"))

        // Only a real T3 frame advances it.
        source.serverSyncedAt = 1_061_000L
        assertEquals(1_061_000L, coordinator.buildStatePacket(1).getLong("syncedAt"))
    }

    @Test
    fun watchSyncProbesTheServerInsteadOfMintingFreshness() {
        val source = FakeSource()
        val transport = FakeTransport()
        val clock = longArrayOf(1_000_000L)
        val coordinator = ApprovalBridgeCoordinator(source, transport) { clock[0] }
        coordinator.bindNode("node-1", "Band")
        source.online = true
        source.serverSyncedAt = 1_000_000L

        clock[0] = 1_020_000L
        coordinator.onWatchMessage("node-1", syncMessage())

        // The band's sync asks T3 to prove it is alive, but the packet still
        // reports the last real server-confirmed time.
        assertEquals(10_000L, source.lastPingMaxAge)
        assertEquals(1_000_000L, transport.lastJson().getLong("syncedAt"))
    }

    @Test
    fun duplicateSubmissionWithNewOpIdResolvesBothAcks() {
        val source = FakeSource()
        val transport = FakeTransport()
        val coordinator = ApprovalBridgeCoordinator(source, transport)
        coordinator.bindNode("node-1", "Band")
        val target = pending()
        source.pending.add(target)
        val rev = ProtocolV2.computeItemRevision(coordinator.approvalItem(target))

        coordinator.onWatchMessage("node-1", decideRaw(target, "accept", "op-first", rev))
        coordinator.onWatchMessage("node-1", decideRaw(target, "accept", "op-second", rev))
        assertEquals(1, source.responses.size)

        source.emitOutcome(DecisionOutcome.APPLIED)
        val acks = transport.sent
            .map { JSONObject(String(it.second, Charsets.UTF_8)) }
            .filter { it.optString("t") == "ack" }
            .associateBy { it.optString("opId") }
        assertEquals("applied", acks["op-first"]?.optString("status"))
        assertEquals("applied", acks["op-second"]?.optString("status"))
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
