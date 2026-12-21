package com.qybaihe.botark.service

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class AppAppearance(val wire: String, val label: String) {
    SYSTEM("system", "跟随系统"),
    LIGHT("light", "浅色"),
    DARK("dark", "深色");

    companion object {
        fun of(raw: String?): AppAppearance = entries.firstOrNull { it.wire == raw } ?: SYSTEM
    }
}

/** Home-screen icons, each an `<activity-alias>` in the manifest; exactly one is enabled. */
enum class AppIcon(val alias: String, val label: String) {
    DEFAULT("com.qybaihe.botark.LauncherDefault", "Link"),
    PORTRAIT("com.qybaihe.botark.LauncherPortrait", "头像")
}

/** Non-secret app preferences (plain SharedPreferences), observable from Compose. */
class AppPreferences private constructor(private val context: Context) {
    private val prefs = context.getSharedPreferences("link_app_prefs", Context.MODE_PRIVATE)
    private val _appearance = MutableStateFlow(AppAppearance.of(prefs.getString(KEY_APPEARANCE, null)))
    val appearance: StateFlow<AppAppearance> = _appearance.asStateFlow()

    fun setAppearance(value: AppAppearance) {
        prefs.edit().putString(KEY_APPEARANCE, value.wire).apply()
        _appearance.value = value
    }

    /** The enabled launcher alias, read from the package manager so it survives reinstalls of prefs. */
    val currentIcon: AppIcon
        get() = AppIcon.entries.firstOrNull { icon ->
            val state = context.packageManager.getComponentEnabledSetting(ComponentName(context, icon.alias))
            if (icon == AppIcon.DEFAULT) state != PackageManager.COMPONENT_ENABLED_STATE_DISABLED
            else state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        } ?: AppIcon.DEFAULT

    /** Swaps the home-screen icon. Some launchers take a few seconds to refresh. */
    fun setIcon(icon: AppIcon) {
        val pm = context.packageManager
        // Enable the new alias first so the app always has a launcher entry.
        pm.setComponentEnabledSetting(
            ComponentName(context, icon.alias),
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
            PackageManager.DONT_KILL_APP
        )
        for (other in AppIcon.entries) {
            if (other == icon) continue
            pm.setComponentEnabledSetting(
                ComponentName(context, other.alias),
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                PackageManager.DONT_KILL_APP
            )
        }
    }

    companion object {
        private const val KEY_APPEARANCE = "appearance"

        @Volatile
        private var instance: AppPreferences? = null

        fun get(context: Context): AppPreferences =
            instance ?: synchronized(this) { instance ?: AppPreferences(context.applicationContext).also { instance = it } }
    }
}
