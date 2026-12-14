package com.t3band.approver

import com.t3band.approver.t3.DecisionResult
import com.t3band.approver.t3.RpcTransport
import com.t3band.approver.t3.RpcTransportFactory
import com.t3band.approver.t3.RpcTransportListener
import com.t3band.approver.t3.T3ConnectionState
import com.t3band.approver.t3.T3RpcClient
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
class T3RpcClientTest {

    private class FakeTransportFactory : RpcTransportFactory {
        val sent = mutableListOf<String>()
        var listener: RpcTransportListener? = null
        var openedUrl: String? = null
        var openedHeaders: Map<String, String> = emptyMap()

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
                    return true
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
    fun respondIsIdempotentAndDeduplicatedPerRequest() {
        val factory = FakeTransportFactory()
        val clock = longArrayOf(1_000_000L)
        val client = newClient(factory) { clock[0] }
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))
        assertTrue(client.isOnlineSynced())

        val first = client.respond("r1", "t1", "accept", "op-1", "rev-1")
        assertNotNull(first)
        assertEquals(1, factory.countRequests("orchestration.dispatchCommand"))

        val second = client.respond("r1", "t1", "accept", "op-1", "rev-1")
        assertEquals(first, second)
        assertEquals(1, factory.countRequests("orchestration.dispatchCommand"))

        // A different decision while the same request is in flight is refused.
        assertNull(client.respond("r1", "t1", "decline", "op-1", "rev-1"))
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

        // Within the 15s TTL the same key is served from cache, no new command.
        clock[0] += 1_000L
        assertEquals(first, client.respond("r1", "t1", "accept", "op-1", "rev-1"))
        assertEquals(1, factory.countRequests("orchestration.dispatchCommand"))
    }

    @Test
    fun respondIsRefusedBeforeFirstSnapshot() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        connectAndOpen(factory, client)

        assertNull(client.respond("r1", "t1", "accept", "op-1", "rev-1"))
        assertEquals(0, factory.countRequests("orchestration.dispatchCommand"))
    }

    @Test
    fun invalidDecisionIsRefused() {
        val factory = FakeTransportFactory()
        val client = newClient(factory)
        val subscriptionId = connectAndOpen(factory, client)
        factory.fireText(snapshotChunk(subscriptionId, JSONArray().put(thread("t1", "r1"))))

        assertNull(client.respond("r1", "t1", "acceptAlways", "op-1", "rev-1"))
        assertEquals(0, factory.countRequests("orchestration.dispatchCommand"))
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
