package com.t3band.approver

import com.t3band.approver.t3.DecisionResult
import com.t3band.approver.t3.DecisionOutcome
import com.t3band.approver.t3.RevGuardEvaluation
import com.t3band.approver.t3.RevGuardResult
import com.t3band.approver.t3.RpcTransport
import com.t3band.approver.t3.RpcTransportFactory
import com.t3band.approver.t3.RpcTransportListener
import com.t3band.approver.t3.T3ConnectionState
import com.t3band.approver.t3.T3RpcClient
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the Effect RPC v2 state machine, URL guard, frame handling and
 * approval-command idempotency. No Android or network is involved.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class T3RpcClientTest {

    private class FakeTransportFactory : RpcTransportFactory {
        val sent = mutableListOf<String>()
        var listener: RpcTransportListener? = null
        var openedUrl: String? = null
        var openedHeaders: Map<String, String> = emptyMap()
        var sendResult = true

        override fun open(
            url: String,
            headers: Map<String, String>,
            listener: RpcTransportListener,
        ): RpcTransport {
            openedUrl = url
            openedHeaders = headers
            this.listener = listener
            return object : RpcTransport {
                override fun send(text: String): Boolean {
                    sent.add(text)
                    return sendResult
                }

                override fun close() {}
            }
        }

        fun fireOpen() {
            listener?.onOpen()
        }

        fun fireText(text: String) {
            listener?.onText(text)
        }

        fun lastRequestIdFor(tag: String): String? {
            for (index in sent.indices.reversed()) {
                val frame = parse(sent[index]) ?: continue
                if (frame.optString("_tag") == "Request" && frame.optString("tag") == tag) {
                    return frame.optString("id")
                }
            }
            return null
        }

        fun countRequests(tag: String): Int = sent.count { text ->
            val frame = parse(text)
            frame != null && frame.optString("_tag") == "Request" && frame.optString("tag") == tag
        }

        private fun parse(text: String): JSONObject? = try {
            JSONObject(text)
        } catch (_: Exception) {
            null
        }
    }

    // ------------------------------------------------------------------
    // URL guard
    // ------------------------------------------------------------------

    @Test(expected = SecurityException::class)
    fun plainLanHttpIsRejectedByDefault() {
        T3RpcClient.normalizeEndpoints("http://192.168.1.20:8787", false)
    }

    @Test
    fun plainLanHttpIsAllowedWhenExplicitlyOptedIn() {
        val endpoints = T3RpcClient.normalizeEndpoints("http://192.168.1.20:8787", true)
        assertEquals("http://192.168.1.20:8787", endpoints.httpBase)
        assertEquals("ws://192.168.1.20:8787/ws?orchestrationProtocol=2", endpoints.wsUrl)
    }

    @Test
    fun loopbackHttpIsAlwaysAllowed() {
        val endpoints = T3RpcClient.normalizeEndpoints("http://127.0.0.1:8787", false)
        assertEquals("http://127.0.0.1:8787", endpoints.httpBase)
    }

    @Test(expected = SecurityException::class)
    fun unsupportedSchemeIsRejected() {
        T3RpcClient.normalizeEndpoints("ftp://example.test", true)
    }

    @Test
    fun httpsBecomesWssWithProtocolTwo() {
        val endpoints = T3RpcClient.normalizeEndpoints("https://t3.example.test", false)
        assertEquals("https://t3.example.test", endpoints.httpBase)
        assertEquals("wss://t3.example.test/ws?orchestrationProtocol=2", endpoints.wsUrl)
    }

    @Test
    fun wsUrlIsNormalizedToHttpBase() {
        val endpoints = T3RpcClient.normalizeEndpoints("ws://127.0.0.1:8787/ws", false)
        assertEquals("http://127.0.0.1:8787", endpoints.httpBase)
    }

    @Test(expected = SecurityException::class)
    fun publicHttpIsRejectedEvenWhenOptedIn() {
        T3RpcClient.normalizeEndpoints("http://example.test:8787", true)
    }

    @Test(expected = SecurityException::class)
    fun urlWithQueryIsRejected() {
        T3RpcClient.normalizeEndpoints("https://t3.example.test/ws?x=1", false)
    }

    @Test(expected = SecurityException::class)
    fun urlWithUserInfoIsRejected() {
        T3RpcClient.normalizeEndpoints("https://user:pass@t3.example.test", false)
    }

    @Test(expected = SecurityException::class)
    fun urlWithEmptyQueryIsRejected() {
        T3RpcClient.normalizeEndpoints("https://t3.example.test?", false)
    }

    @Test(expected = SecurityException::class)
    fun urlWithEmptyFragmentIsRejected() {
        T3RpcClient.normalizeEndpoints("https://t3.example.test#", false)
    }

    @Test(expected = SecurityException::class)
    fun urlWithEmptyUserInfoIsRejected() {
        T3RpcClient.normalizeEndpoints("https://@t3.example.test", false)
    }

    @Test
    fun respondIfRevMatchesRejectsAStaleRevisionWithoutDispatching() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))
        val pending = client.pendingApprovals().single()

        var outcomes = 0
        val result = client.respondIfRevMatches(
            threadId = pending.threadId,
            requestId = pending.requestId,
            expectedRev = "ffffffffffffffff",
            decision = "accept",
            opId = "op-stale",
            evaluate = { RevGuardEvaluation("0123456789abcdef") },
            onOutcome = { outcomes += 1 },
        )

        assertEquals(RevGuardResult.RevMismatch, result)
        assertEquals(0, outcomes)
        assertTrue(
            "a stale revision must never be dispatched",
            factory.sent.none { it.contains("orchestration.dispatchCommand") },
        )
    }

    // ------------------------------------------------------------------
    // Handshake / chunks / ping
    // ------------------------------------------------------------------

    @Test
    fun chunkIsAcknowledgedAndSnapshotGoesOnline() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val subscriptionId = connectAndOpen(factory, client)

        assertEquals(T3ConnectionState.HANDSHAKING, client.state)
        assertFalse(client.isOnlineSynced())

        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        assertEquals(T3ConnectionState.ONLINE_SYNCED, client.state)
        assertTrue(client.isOnlineSynced())
        assertNotNull(
            "stream chunk must be acked",
            factory.sent.mapNotNull { parseFrame(it) }
                .firstOrNull { it.optString("_tag") == "Ack" && it.optString("requestId") == subscriptionId },
        )
    }

    @Test
    fun pingIsAnsweredWithPong() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        connectAndOpen(factory, client)

        factory.fireText("{\"_tag\":\"Ping\"}")

        assertTrue(
            factory.sent.mapNotNull { parseFrame(it) }.any { it.optString("_tag") == "Pong" },
        )
    }

    // ------------------------------------------------------------------
    // Snapshot semantics
    // ------------------------------------------------------------------

    @Test
    fun repositoryRootsSnapshotPreservesExistingPendingApprovals() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val subscriptionId = connectAndOpen(factory, client)

        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))
        assertEquals(1, client.pendingApprovals().size)

        // A repository identity refresh reuses `snapshot` with an empty thread
        // list; it must not wipe the pending approvals.
        factory.fireText(snapshotChunk(subscriptionId, JSONArray(), roots = true))
        assertEquals(1, client.pendingApprovals().size)

        // A genuine empty snapshot without roots does clear them.
        factory.fireText(snapshotChunk(subscriptionId, JSONArray(), roots = false))
        assertEquals(0, client.pendingApprovals().size)
    }

    // ------------------------------------------------------------------
    // Exit cause extraction
    // ------------------------------------------------------------------

    @Test
    fun exitCauseExtractsNestedErrorMessage() {
        val client = newClient(FakeTransportFactory())

        val objectCause = JSONObject("{\"_tag\":\"Failure\",\"cause\":[{\"error\":{\"message\":\"boom\"}}]}")
        assertEquals("boom", client.extractExitError(objectCause))

        val defectCause = JSONObject("{\"_tag\":\"Failure\",\"cause\":[{\"defect\":\"bad\"}]}")
        assertEquals("bad", client.extractExitError(defectCause))

        assertNull(client.extractExitError(JSONObject("{\"_tag\":\"Success\"}")))
        assertNull(client.extractExitError(null))
    }

    // ------------------------------------------------------------------
    // Approval command idempotency
    // ------------------------------------------------------------------

    @Test
    fun respondOnlyReportsAppliedAfterExitSuccess() {
        val factory = FakeTransportFactory()
        val clock = longArrayOf(1_000_000L)
        val client = newClient(factory) { clock[0] }
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))
        assertTrue(client.isOnlineSynced())

        val outcomes = mutableListOf<DecisionOutcome>()
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(1, factory.countRequests("orchestration.dispatchCommand"))
        // Dispatching a command is not the same as T3 accepting it.
        assertTrue("must not report applied before Exit.Success", outcomes.isEmpty())

        // A different decision while the same request is in flight is refused.
        client.respond("r1", "t1", "decline", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(listOf(DecisionOutcome.FAILED), outcomes)
        assertEquals(1, factory.countRequests("orchestration.dispatchCommand"))

        var result: DecisionResult? = null
        client.onDecisionResult = { result = it }
        val dispatchId = factory.lastRequestIdFor("orchestration.dispatchCommand")
        assertNotNull(dispatchId)
        factory.fireText(
            JSONObject()
                .put("_tag", "Exit")
                .put("requestId", dispatchId)
                .put("exit", JSONObject().put("_tag", "Success"))
                .toString(),
        )
        assertNotNull(result)
        assertTrue(result!!.ok)
        assertEquals("accept", result!!.decision)
        assertEquals(listOf(DecisionOutcome.FAILED, DecisionOutcome.APPLIED), outcomes)

        // Within the 15s TTL the same key is served from cache, no new command.
        clock[0] += 1_000L
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(DecisionOutcome.APPLIED, outcomes.last())
        assertEquals(1, factory.countRequests("orchestration.dispatchCommand"))
    }

    @Test
    fun respondFailsBeforeFirstSnapshot() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        connectAndOpen(factory, client)

        val outcomes = mutableListOf<DecisionOutcome>()
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(listOf(DecisionOutcome.FAILED), outcomes)
        assertEquals(0, factory.countRequests("orchestration.dispatchCommand"))
    }

    @Test
    fun invalidDecisionIsRefused() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        val outcomes = mutableListOf<DecisionOutcome>()
        client.respond("r1", "t1", "acceptAlways", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(listOf(DecisionOutcome.REJECTED), outcomes)
        assertEquals(0, factory.countRequests("orchestration.dispatchCommand"))
    }

    @Test
    fun sendFailureIsReportedAsFailedAndNeverCachedAsApplied() {
        val factory = FakeTransportFactory()
        val clock = longArrayOf(1_000_000L)
        val client = newClient(factory) { clock[0] }
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        factory.sendResult = false
        val outcomes = mutableListOf<DecisionOutcome>()
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(listOf(DecisionOutcome.FAILED), outcomes)
        assertFalse("failed dispatch must not be cached", outcomes.contains(DecisionOutcome.APPLIED))

        // A later retry is dispatched again instead of replaying a fake success.
        factory.sendResult = true
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        assertEquals(2, factory.countRequests("orchestration.dispatchCommand"))
        assertEquals(DecisionOutcome.FAILED, outcomes.last())
    }

    @Test
    fun exitFailureIsReportedAsRejected() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        val outcomes = mutableListOf<DecisionOutcome>()
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        val dispatchId = factory.lastRequestIdFor("orchestration.dispatchCommand")
        assertNotNull(dispatchId)
        factory.fireText(
            JSONObject()
                .put("_tag", "Exit")
                .put("requestId", dispatchId)
                .put("exit", JSONObject().put("_tag", "Failure").put("cause", "denied"))
                .toString(),
        )
        assertEquals(listOf(DecisionOutcome.REJECTED), outcomes)
    }

    @Test
    fun dispatchTimeoutIsReportedAsExpired() = runTest {
        val factory = FakeTransportFactory()
        val client = T3RpcClient(
            transportFactory = factory,
            now = { 1_000_000L },
            scope = this,
            reconnectEnabled = false,
        )
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        val outcomes = mutableListOf<DecisionOutcome>()
        client.respond("r1", "t1", "accept", "op-1", "rev-1") { outcomes.add(it) }
        runCurrent()
        assertTrue(outcomes.isEmpty())

        advanceTimeBy(15_001L)
        runCurrent()
        assertEquals(listOf(DecisionOutcome.EXPIRED), outcomes)
    }

    @Test
    fun multipleChangeListenersAllFire() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val hits = mutableListOf<String>()
        val runtime: () -> Unit = { hits.add("runtime") }
        val coordinator: () -> Unit = { hits.add("coordinator") }
        client.addChangeListener(runtime)
        client.addChangeListener(coordinator)

        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        assertTrue(hits.contains("runtime"))
        assertTrue(hits.contains("coordinator"))

        client.removeChangeListener(runtime)
        hits.clear()
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t2", "r2"))))
        assertFalse(hits.contains("runtime"))
        assertTrue(hits.contains("coordinator"))
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private fun newClient(
        factory: FakeTransportFactory,
        clock: () -> Long = { 1_000_000L },
    ): T3RpcClient = T3RpcClient(
        transportFactory = factory,
        now = clock,
        reconnectEnabled = false,
    )

    private fun connectAndOpen(factory: FakeTransportFactory, client: T3RpcClient): String {
        assertTrue(client.connect("https://t3.example.test", "test-token", false))
        assertEquals("wss://t3.example.test/ws?orchestrationProtocol=2", factory.openedUrl)
        assertEquals("Bearer test-token", factory.openedHeaders["Authorization"])
        factory.fireOpen()
        val subscriptionId = factory.lastRequestIdFor("orchestration.subscribeShell")
        assertNotNull("shell subscription was not sent", subscriptionId)
        return subscriptionId!!
    }

    private fun snapshotChunk(requestId: String, threads: JSONArray, roots: Boolean = false): String {
        val item = JSONObject()
            .put("kind", "snapshot")
            .put("snapshot", JSONObject().put("threads", threads))
        if (roots) item.put("resolvedRepositoryIdentityRoots", JSONArray())
        val values = JSONArray().put(item)
        return JSONObject()
            .put("_tag", "Chunk")
            .put("requestId", requestId)
            .put("values", values)
            .toString()
    }

    private fun thread(id: String, pendingId: String? = null): JSONObject {
        val thread = JSONObject().put("id", id).put("title", "Thread $id")
        if (pendingId != null) {
            thread.put(
                "pendingRuntimeRequest",
                JSONObject()
                    .put("id", pendingId)
                    .put("kind", "command")
                    .put("createdAt", "2026-12-14T00:00:00Z")
                    .put("userOnly", false),
            )
        }
        return thread
    }

    private fun parseFrame(text: String): JSONObject? = try {
        JSONObject(text)
    } catch (_: Exception) {
        null
    }
}
