package com.t3band.approver

import com.t3band.approver.protocol.ProtocolV2
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Locks ProtocolV2.kt to shared/protocol.mjs through the 40 shared vectors.
 */
class ProtocolV2Test {

    @Test
    fun fnvVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("fnv")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val input = vector.optString("input", "")
            assertEquals("fnv($input)", vector.getString("hex"), ProtocolV2.fnv1a64Hex(input))
        }
    }

    @Test
    fun revisionVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("revisions")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val item = vector.getJSONObject("item")
            assertEquals("revision #$index", vector.getString("rev"), ProtocolV2.computeItemRevision(item))
        }
    }

    @Test
    fun compactVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("compact")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val actual = ProtocolV2.compactApprovalItem(vector.getJSONObject("item"))
            assertJsonEquals(vector.getString("name"), vector.getJSONObject("expect"), actual)
        }
    }

    @Test
    fun requestKindIsCappedAndPlaceholderStaysEmpty() {
        val longKind = "k".repeat(40)
        val item = JSONObject()
            .put("id", "r1")
            .put("tid", "t1")
            .put("requestKind", longKind)
            .put("prompt", "x")
            .put("allowWatchApprove", true)
        val compact = ProtocolV2.compactApprovalItem(item)
        assertEquals("kind length", 24, compact.getString("k").length)
        assertEquals("kind value", "k".repeat(23) + "\u2026", compact.getString("k"))

        val items = mutableListOf<JSONObject>()
        for (index in 0 until 5) {
            items.add(
                JSONObject()
                    .put("id", "r$index")
                    .put("tid", "t$index")
                    .put("requestKind", "command")
                    .put("prompt", "x".repeat(400))
                    .put("risk", "low")
                    .put("allowWatchApprove", true)
                    .put("ts", 1800000000000L + index),
            )
        }
        val packet = ProtocolV2.buildStatePacket(
            items = items,
            page = 1,
            pageSize = 3,
            maxBytes = 300,
        )
        val pageItems = packet.getJSONArray("items")
        assertEquals("collapsed to placeholder", 1, pageItems.length())
        assertEquals("placeholder acts empty", 0, pageItems.getJSONObject(0).getJSONArray("acts").length())
        assertTrue("placeholder trunc", pageItems.getJSONObject(0).getBoolean("trunc"))
        assertTrue("hasMore", packet.getBoolean("hasMore"))
        assertTrue("budget", ProtocolV2.jsJsonUtf8Length(packet) <= 300)
    }

    @Test
    fun stateVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("state")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val args = vector.getJSONObject("args")
            val items = mutableListOf<JSONObject>()
            val array = args.getJSONArray("items")
            for (itemIndex in 0 until array.length()) {
                items.add(array.getJSONObject(itemIndex))
            }
            val actual = ProtocolV2.buildStatePacket(
                online = args.getBoolean("online"),
                syncedAt = args.getLong("syncedAt"),
                seq = args.getLong("seq"),
                items = items,
                page = args.getInt("page"),
                pageSize = args.getInt("pageSize"),
                maxBytes = if (args.has("maxBytes")) args.getInt("maxBytes") else ProtocolV2.MAX_STATE_BYTES,
            )
            assertJsonEquals(vector.getString("name"), vector.getJSONObject("expect"), actual)
        }
    }

    @Test
    fun ackVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("ack")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val args = vector.getJSONObject("args")
            val actual = ProtocolV2.buildAckPacket(
                id = args.optString("id", ""),
                rev = args.optString("rev", ""),
                opId = args.optString("opId", ""),
                status = args.getString("status"),
                msg = args.optString("msg", ""),
            )
            assertJsonEquals(vector.getString("name"), vector.getJSONObject("expect"), actual)
        }
    }

    @Test
    fun parseVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("parse")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val name = vector.getString("name")
            val expect = vector.getJSONObject("expect")
            val message = ProtocolV2.parseWatchMessage(vector.getString("raw"))

            assertEquals("$name · ok", expect.getBoolean("ok"), message.ok)
            if (expect.has("error")) {
                assertEquals("$name · error", expect.getString("error"), message.error)
            }
            if (expect.has("type")) {
                assertEquals("$name · type", expect.getString("type"), message.type)
            }
            if (expect.has("page")) {
                assertEquals("$name · page", expect.getInt("page"), message.page ?: Int.MIN_VALUE)
            }
            if (expect.has("n")) {
                assertEquals("$name · n", expect.getDouble("n"), message.n ?: Double.NaN, 1e-9)
            }
            if (expect.has("requestId")) {
                assertEquals("$name · requestId", expect.getString("requestId"), message.requestId)
            }
            if (expect.has("threadId")) {
                assertEquals("$name · threadId", expect.getString("threadId"), message.threadId)
            }
            if (expect.has("rev")) {
                assertEquals("$name · rev", expect.getString("rev"), message.rev)
            }
            if (expect.has("decision")) {
                assertEquals("$name · decision", expect.getString("decision"), message.decision)
            }
            if (expect.has("opId")) {
                assertEquals("$name · opId", expect.getString("opId"), message.opId)
            }
        }
    }

    @Test
    fun truncationVectorsMatch() {
        val vectors = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONArray("truncation")
        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val name = vector.getString("name")
            val info = ProtocolV2.truncateTextInfo(vector.getString("input"), vector.getInt("maxLen"))
            assertEquals("$name · text", vector.getString("expectText"), info.text)
            assertEquals("$name · truncated", vector.getBoolean("expectTruncated"), info.truncated)
            if (vector.optBoolean("validUtf16", false)) {
                assertValidUtf16(name, info.text)
            }
        }
    }

    @Test
    fun pongVectorMatches() {
        val pong = TestFixtures.jsonObject("protocol-v2-vectors.json").getJSONObject("pong")
        val actual = ProtocolV2.buildPongPacket(pong.getInt("n"), pong.getLong("ts"))
        assertJsonEquals("pong", pong.getJSONObject("expect"), actual)
    }

    @Test
    fun totalVectorCountIsForty() {
        val root = TestFixtures.jsonObject("protocol-v2-vectors.json")
        var total = 0
        for (key in listOf("fnv", "revisions", "compact", "state", "ack", "parse", "truncation")) {
            total += root.getJSONArray(key).length()
        }
        total += 1 // pong
        assertEquals(40, total)
    }

    private fun assertJsonEquals(name: String, expected: Any, actual: Any) {
        val similar = when {
            expected is JSONObject && actual is JSONObject -> expected.similar(actual)
            expected is JSONArray && actual is JSONArray -> expected.similar(actual)
            else -> expected == actual
        }
        assertTrue(
            "$name\n  expected=$expected\n  actual=$actual",
            similar,
        )
    }

    private fun assertValidUtf16(name: String, text: String) {
        var index = 0
        while (index < text.length) {
            val char = text[index]
            if (Character.isHighSurrogate(char)) {
                assertTrue(
                    "$name · unpaired high surrogate at $index",
                    index + 1 < text.length && Character.isLowSurrogate(text[index + 1]),
                )
                index += 2
            } else if (Character.isLowSurrogate(char)) {
                fail("$name · unpaired low surrogate at $index")
            } else {
                index += 1
            }
        }
    }
}
