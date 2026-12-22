package com.qybaihe.botark.service

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.WorkspaceSnapshot
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File

/**
 * Android Keystore-backed EncryptedSharedPreferences vault for paired desktop tokens
 * and direct-connect Hermes API credentials, plus private app-storage snapshot cache.
 */
class SecureVault(private val context: Context) : OpenClawKeyStore {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val prefs: SharedPreferences by lazy {
        runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                "botark_secure_vault",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        }.getOrElse {
            context.getSharedPreferences("botark_vault_fallback", Context.MODE_PRIVATE)
        }
    }

    private val cacheFile: File
        get() = File(context.filesDir, "workspace-cache.json")

    fun savePairedDesktop(info: PairedDesktopInfo) {
        prefs.edit().putString(KEY_PAIRED_DESKTOP, json.encodeToString(info)).apply()
    }

    fun loadPairedDesktop(): PairedDesktopInfo? {
        val raw = prefs.getString(KEY_PAIRED_DESKTOP, null) ?: return null
        return runCatching { json.decodeFromString<PairedDesktopInfo>(raw) }.getOrNull()
    }

    fun clearPairedDesktop() {
        prefs.edit().remove(KEY_PAIRED_DESKTOP).apply()
    }

    fun saveDirectHermesCredentials(creds: List<DirectHermesCredential>) {
        prefs.edit().putString(KEY_DIRECT_HERMES, json.encodeToString(creds)).apply()
    }

    fun loadDirectHermesCredentials(): List<DirectHermesCredential> {
        val raw = prefs.getString(KEY_DIRECT_HERMES, null) ?: return emptyList()
        return runCatching { json.decodeFromString<List<DirectHermesCredential>>(raw) }.getOrDefault(emptyList())
    }

    fun clearDirectHermesCredentials() {
        prefs.edit().remove(KEY_DIRECT_HERMES).apply()
    }

    fun saveDirectOpenClawCredentials(creds: List<DirectOpenClawCredential>) {
        prefs.edit().putString(KEY_DIRECT_OPENCLAW, json.encodeToString(creds)).apply()
    }

    fun loadDirectOpenClawCredentials(): List<DirectOpenClawCredential> {
        val raw = prefs.getString(KEY_DIRECT_OPENCLAW, null) ?: return emptyList()
        return runCatching { json.decodeFromString<List<DirectOpenClawCredential>>(raw) }.getOrDefault(emptyList())
    }

    fun clearDirectOpenClawCredentials() {
        prefs.edit().remove(KEY_DIRECT_OPENCLAW).apply()
    }

    /** This phone's single OpenClaw device identity (raw Ed25519 seed), shared by every gateway. */
    override fun loadDeviceKey(): ByteArray? =
        prefs.getString(KEY_OPENCLAW_DEVICE_KEY, null)?.let { runCatching { java.util.Base64.getDecoder().decode(it) }.getOrNull() }

    override fun saveDeviceKey(seed: ByteArray) {
        prefs.edit().putString(KEY_OPENCLAW_DEVICE_KEY, java.util.Base64.getEncoder().encodeToString(seed)).apply()
    }

    fun saveSnapshotCache(snapshot: WorkspaceSnapshot) {
        runCatching {
            val tmp = File(context.filesDir, "workspace-cache.json.tmp")
            tmp.writeText(json.encodeToString(snapshot.withoutLocalRelayMessages()))
            tmp.renameTo(cacheFile)
        }
    }

    fun loadSnapshotCache(): WorkspaceSnapshot {
        if (!cacheFile.exists()) return WorkspaceSnapshot.EMPTY
        return runCatching {
            json.decodeFromString<WorkspaceSnapshot>(cacheFile.readText())
        }.getOrDefault(WorkspaceSnapshot.EMPTY)
    }

    fun clearSnapshotCache() {
        runCatching { cacheFile.delete() }
    }

    companion object {
        private const val KEY_PAIRED_DESKTOP = "paired_desktop_v1"
        private const val KEY_DIRECT_HERMES = "direct_hermes_v1"
        private const val KEY_DIRECT_OPENCLAW = "direct_openclaw_v1"
        private const val KEY_OPENCLAW_DEVICE_KEY = "openclaw_device_key_v1"
    }
}
