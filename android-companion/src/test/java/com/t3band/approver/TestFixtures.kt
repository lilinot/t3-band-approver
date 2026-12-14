package com.t3band.approver

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Locates the shared cross-end fixture files from a Gradle unit-test working
 * directory. Gradle may run tests from the module directory or the repo root,
 * so every plausible relative path plus an upward walk is tried.
 */
object TestFixtures {

    fun resolve(name: String): File {
        val relative = listOf(
            "../tests/fixtures/$name",
            "tests/fixtures/$name",
            "../../tests/fixtures/$name",
        )
        for (candidate in relative) {
            val file = File(candidate)
            if (file.isFile) return file
        }

        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (dir != null) {
            val file = File(dir, "tests/fixtures/$name")
            if (file.isFile) return file
            dir = dir.parentFile
        }

        throw IllegalStateException(
            "找不到测试向量 $name（当前目录: ${System.getProperty("user.dir")}）",
        )
    }

    fun jsonArray(name: String): JSONArray =
        JSONArray(resolve(name).readText(Charsets.UTF_8))

    fun jsonObject(name: String): JSONObject =
        JSONObject(resolve(name).readText(Charsets.UTF_8))
}
