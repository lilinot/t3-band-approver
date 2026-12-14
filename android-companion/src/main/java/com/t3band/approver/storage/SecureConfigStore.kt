package com.t3band.approver.storage

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encrypted local configuration for the T3 Band Approver companion.
 *
 * Non-secret settings live in a private SharedPreferences file. The Bearer
 * access token is the only secret and is always encrypted with an
 * Android Keystore AES-256-GCM key; plaintext never touches disk.
 */
class SecureConfigStore(context: Context) {

    companion object {
        private const val PREFS_NAME = "t3_band_approver_secure"
        private const val KEY_SERVER_URL = "serverUrl"
        private const val KEY_BOUND_NODE_ID = "boundNodeId"
        private const val KEY_BOUND_NODE_NAME = "boundNodeName"
        private const val KEY_ALLOW_INSECURE_LAN_HTTP = "allowInsecureLanHttp"
        private const val KEY_DND_ENABLED = "dndEnabled"
        private const val KEY_NOTIFY_ON_BAND = "notifyOnBand"
        private const val KEY_ACCESS_TOKEN = "accessTokenEnc"

        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "t3band_approver_token_key"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
    }

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    // ------------------------------------------------------------------
    // Server URL (changing it invalidates any saved token)
    // ------------------------------------------------------------------

    val serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, "") ?: ""

    /**
     * Persist the server URL. Whenever the normalized URL changes, the stored
     * access token is cleared atomically in the same edit - a token minted for
     * one endpoint must never be replayed against another.
     *
     * @return true when the normalized URL changed (and the token was cleared).
     */
    fun updateServerUrl(newUrl: String): Boolean {
        val previous = normalizeServerUrl(serverUrl)
        val next = normalizeServerUrl(newUrl)
        val changed = previous != next
        val editor = prefs.edit().putString(KEY_SERVER_URL, newUrl.trim())
        if (changed) editor.remove(KEY_ACCESS_TOKEN)
        editor.apply()
        return changed
    }

    // ------------------------------------------------------------------
    // Bound band node
    // ------------------------------------------------------------------

    var boundNodeId: String
        get() = prefs.getString(KEY_BOUND_NODE_ID, "") ?: ""
        set(value) = prefs.edit().putString(KEY_BOUND_NODE_ID, value.trim()).apply()

    var boundNodeName: String
        get() = prefs.getString(KEY_BOUND_NODE_NAME, "") ?: ""
        set(value) = prefs.edit().putString(KEY_BOUND_NODE_NAME, value.trim()).apply()

    fun saveBoundNode(nodeId: String, nodeName: String) {
        prefs.edit()
            .putString(KEY_BOUND_NODE_ID, nodeId.trim())
            .putString(KEY_BOUND_NODE_NAME, nodeName.trim())
            .apply()
    }

    fun clearBoundNode() {
        prefs.edit().remove(KEY_BOUND_NODE_ID).remove(KEY_BOUND_NODE_NAME).apply()
    }

    // ------------------------------------------------------------------
    // Booleans
    // ------------------------------------------------------------------

    var allowInsecureLanHttp: Boolean
        get() = prefs.getBoolean(KEY_ALLOW_INSECURE_LAN_HTTP, false)
        set(value) = prefs.edit().putBoolean(KEY_ALLOW_INSECURE_LAN_HTTP, value).apply()

    var dndEnabled: Boolean
        get() = prefs.getBoolean(KEY_DND_ENABLED, false)
        set(value) = prefs.edit().putBoolean(KEY_DND_ENABLED, value).apply()

    var notifyOnBand: Boolean
        get() = prefs.getBoolean(KEY_NOTIFY_ON_BAND, true)
        set(value) = prefs.edit().putBoolean(KEY_NOTIFY_ON_BAND, value).apply()

    // ------------------------------------------------------------------
    // Access token (AES-256-GCM via Android Keystore)
    // ------------------------------------------------------------------

    /** True when an encrypted token is present. Never decrypts for display. */
    fun hasToken(): Boolean = !prefs.getString(KEY_ACCESS_TOKEN, null).isNullOrEmpty()

    fun accessToken(): String? {
        val stored = prefs.getString(KEY_ACCESS_TOKEN, null) ?: return null
        val plain = decrypt(stored)
        if (plain == null) {
            // A corrupt or undecryptable token must not linger.
            prefs.edit().remove(KEY_ACCESS_TOKEN).apply()
        }
        return plain
    }

    fun setAccessToken(token: String) {
        val trimmed = token.trim()
        if (trimmed.isEmpty()) {
            clearToken()
            return
        }
        val encrypted = encrypt(trimmed)
        if (encrypted == null) {
            prefs.edit().remove(KEY_ACCESS_TOKEN).apply()
        } else {
            prefs.edit().putString(KEY_ACCESS_TOKEN, encrypted).apply()
        }
    }

    fun clearToken() {
        prefs.edit().remove(KEY_ACCESS_TOKEN).apply()
    }

    // ------------------------------------------------------------------
    // Crypto helpers
    // ------------------------------------------------------------------

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val existing = keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
        if (existing != null) return existing.secretKey

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    private fun encrypt(plain: String): String? = try {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val cipherText = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val ivEncoded = Base64.encodeToString(iv, Base64.NO_WRAP)
        val textEncoded = Base64.encodeToString(cipherText, Base64.NO_WRAP)
        ivEncoded + ":" + textEncoded
    } catch (_: Exception) {
        null
    }

    private fun decrypt(stored: String): String? = try {
        val separator = stored.indexOf(':')
        if (separator <= 0) {
            null
        } else {
            val iv = Base64.decode(stored.substring(0, separator), Base64.NO_WRAP)
            val cipherText = Base64.decode(stored.substring(separator + 1), Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(cipherText), Charsets.UTF_8)
        }
    } catch (_: Exception) {
        null
    }

    private fun normalizeServerUrl(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val withScheme = if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(trimmed)) {
            trimmed
        } else {
            "https://" + trimmed
        }
        return try {
            val uri = URI(withScheme)
            val scheme = when (uri.scheme?.lowercase()) {
                "ws" -> "http"
                "wss" -> "https"
                else -> uri.scheme?.lowercase()
            } ?: return withScheme.trimEnd('/')
            val host = uri.host?.lowercase() ?: return withScheme.trimEnd('/')
            val port = if (uri.port > 0) ":" + uri.port else ""
            val path = (uri.path ?: "").trimEnd('/')
            scheme + "://" + host + port + path
        } catch (_: Exception) {
            withScheme.trimEnd('/')
        }
    }
}
