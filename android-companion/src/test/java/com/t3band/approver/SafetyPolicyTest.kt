package com.t3band.approver

import com.t3band.approver.policy.SafetyPolicy
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Locks SafetyPolicy.kt to shared/safety.mjs through the 132 shared vectors.
 */
class SafetyPolicyTest {

    @Test
    fun allSafetyVectorsMatch() {
        val vectors = TestFixtures.jsonArray("safety-vectors.json")
        assertEquals("safety 向量数量", 132, vectors.length())

        for (index in 0 until vectors.length()) {
            val vector = vectors.getJSONObject(index)
            val name = vector.optString("name", "#$index")
            val request = vector.getJSONObject("request")
            val expect = vector.getJSONObject("expect")
            val actual = SafetyPolicy.assess(request)

            assertEquals("$name · risk", expect.getString("risk"), actual.risk)
            assertEquals(
                "$name · allowWatchApprove",
                expect.getBoolean("allowWatchApprove"),
                actual.allowWatchApprove,
            )
            assertEquals("$name · blocked", expect.getBoolean("blocked"), actual.blocked)
        }
    }
}
