package com.t3band.approver.storage

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import java.net.URI
import java.security.KeyStore
import javax.crypto.AEADBadTagException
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
 *
 * The ciphertext is bound to the normalized server URL through GCM AAD, so a
 * token encrypted for one endpoint can never be decrypted for another. A
 * monotonically increasing `configVersion` lets callers prove that the server
 * URL did not change while an asynchronous pairing exchange was in flight.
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
        private const val KEY_CONFIG_VERSION = "configVersion"

        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "t3band_approver_token_key"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
    }

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    // Serializes every read-modify-write of the URL, token and version so a
    // concurrent pairing exchange can never clobber a newer configuration.
    private val ioLock = Any()

    // ------------------------------------------------------------------
    // Server URL / config version
    // ------------------------------------------------------------------

    val serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, "") ?: ""

    /**
     * Monotonic counter bumped whenever the server URL changes or the token is
     * cleared. A pairing exchange snapshots it before the network call and only
     * commits its result when the value is unchanged.
     */
    val configVersion: Long
        get() = prefs.getLong(KEY_CONFIG_VERSION, 0L)

    /**
     * Persist the server URL. Whenever the normalized URL changes, the stored
     * access token is cleared and the config version is incremented in the same
     * atomic commit - a token minted for one endpoint must never be replayed
     * against another.
     *
     * @return true when the normalized URL changed (and the token was cleared).
     */
    fun updateServerUrl(newUrl: String): Boolean {
        val trimmed = newUrl.trim()
        synchronized(ioLock) {
            val previous = normalizeServerUrl(serverUrl)
            val next = normalizeServerUrl(trimmed)
            val changed = previous != next
            val editor = prefs.edit().putString(KEY_SERVER_URL, trimmed)
            if (changed) {
                editor.putLong(KEY_CONFIG_VERSION, prefs.getLong(KEY_CONFIG_VERSION, 0L) + 1)
                editor.remove(KEY_ACCESS_TOKEN)
            }
            editor.commit()
            return changed
        }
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
    // Access token (AES-256-GCM via Android Keystore, AAD-bound to the URL)
    // ------------------------------------------------------------------

    /** True when an encrypted token is present. Never decrypts for display. */
    fun hasToken(): Boolean = !prefs.getString(KEY_ACCESS_TOKEN, null).isNullOrEmpty()

    fun accessToken(): String? {
        val stored = prefs.getString(KEY_ACCESS_TOKEN, null) ?: return null
        val aad = normalizeServerUrl(serverUrl)
        val plain = try {
            decrypt(stored, aad)
        } catch (_: KeyPermanentlyInvalidatedException) {
            // The Keystore key was rotated/invalidated; drop it so the next
            // write regenerates a fresh key instead of silently failing.
            rebuildKey()
            null
        } catch (_: AEADBadTagException) {
            // Ciphertext was minted for a different URL (or a pre-AAD build),
            // or the key material no longer matches. Drop the key so the next
            // write re-establishes a clean Keystore key instead of looping.
            rebuildKey()
            null
        } catch (_: Exception) {
            null
        }
        if (plain == null) {
            synchronized(ioLock) {
                prefs.edit().remove(KEY_ACCESS_TOKEN).commit()
            }
        }
        return plain
    }

    /**
     * Store a token for the current URL.
     *
     * @return true only when the ciphertext was actually persisted.
     */
    fun setAccessToken(token: String): Boolean {
        val trimmed = token.trim()
        if (trimmed.isEmpty()) {
            clearToken()
            return false
        }
        return setAccessTokenIfVersionMatches(serverUrl, configVersion, trimmed)
    }

    /**
     * Store a token only if the server URL and config version still match the
     * snapshot the caller captured before an asynchronous pairing exchange.
     *
     * @return true only when the token was persisted; false on any mismatch or
     * encryption failure, with no silent fallback.
     */
    fun setAccessTokenIfVersionMatches(
        expectedUrl: String,
        expectedVersion: Long,
        token: String,
    ): Boolean {
        val trimmed = token.trim()
        if (trimmed.isEmpty()) return false
        synchronized(ioLock) {
            val currentUrl = normalizeServerUrl(serverUrl)
            val expected = normalizeServerUrl(expectedUrl)
            val currentVersion = prefs.getLong(KEY_CONFIG_VERSION, 0L)
            if (currentUrl != expected || currentVersion != expectedVersion) return false

            val encrypted = try {
                encrypt(trimmed, currentUrl)
            } catch (_: KeyPermanentlyInvalidatedException) {
                rebuildKey()
                try {
                    encrypt(trimmed, currentUrl)
                } catch (_: Exception) {
                    null
                }
            } catch (_: Exception) {
                null
            }
            if (encrypted == null) {
                prefs.edit().remove(KEY_ACCESS_TOKEN).commit()
                return false
            }
            return prefs.edit().putString(KEY_ACCESS_TOKEN, encrypted).commit()
        }
    }

    fun clearToken() {
        synchronized(ioLock) {
            prefs.edit()
                .putLong(KEY_CONFIG_VERSION, prefs.getLong(KEY_CONFIG_VERSION, 0L) + 1)
                .remove(KEY_ACCESS_TOKEN)
                .commit()
        }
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

    /** Delete the Keystore entry so the next [getOrCreateKey] mints a new key. */
    private fun rebuildKey() {
        try {
            val keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (keyStore.containsAlias(KEY_ALIAS)) keyStore.deleteEntry(KEY_ALIAS)
        } catch (_: Exception) {
            // A failed delete must not crash the caller; the next write retries.
        }
    }

    private fun encrypt(plain: String, aad: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        val cipherText = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val ivEncoded = Base64.encodeToString(iv, Base64.NO_WRAP)
        val textEncoded = Base64.encodeToString(cipherText, Base64.NO_WRAP)
        return ivEncoded + ":" + textEncoded
    }

    private fun decrypt(stored: String, aad: String): String {
        val separator = stored.indexOf(':')
        require(separator > 0) { "malformed token ciphertext" }
        val iv = Base64.decode(stored.substring(0, separator), Base64.NO_WRAP)
        val cipherText = Base64.decode(stored.substring(separator + 1), Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(cipherText), Charsets.UTF_8)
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
