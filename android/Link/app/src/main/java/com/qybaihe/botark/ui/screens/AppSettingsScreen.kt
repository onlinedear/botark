package com.qybaihe.botark.ui.screens

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.qybaihe.botark.R
import com.qybaihe.botark.service.AppAppearance
import com.qybaihe.botark.service.AppIcon
import com.qybaihe.botark.service.AppPreferences
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.viewmodel.BotArkUiState

/** Settings: appearance, home-screen icon, notifications and about. */
@Composable
fun AppSettingsScreen(state: BotArkUiState, onClose: () -> Unit) {
    val palette = ArkColors.current
    val context = LocalContext.current
    val prefs = remember { AppPreferences.get(context) }
    val appearance by prefs.appearance.collectAsState()
    var icon by remember { mutableStateOf(prefs.currentIcon) }
    var notificationsOn by remember { mutableStateOf(NotificationManagerCompat.from(context).areNotificationsEnabled()) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    // Re-read after coming back from the system notification settings.
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            notificationsOn = NotificationManagerCompat.from(context).areNotificationsEnabled()
        }
    }
    val version = remember {
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "—"
    }

    BackHandler(onBack = onClose)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .clickable(onClick = onClose)
            ) {
                Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "返回", tint = palette.textPrimary, modifier = Modifier.size(17.dp))
            }
            Spacer(Modifier.size(10.dp))
            Text("设置", fontSize = 18.sp, fontWeight = FontWeight.Bold, color = palette.textPrimary)
        }

        Column(
            verticalArrangement = Arrangement.spacedBy(18.dp),
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp)
        ) {
            SettingsSection("外观") {
                AppAppearance.entries.forEachIndexed { index, option ->
                    if (index > 0) SettingsDivider()
                    SettingsRow(
                        title = option.label,
                        selected = appearance == option,
                        onClick = { prefs.setAppearance(option) }
                    )
                }
            }

            SettingsSection("应用图标", footer = "换图标后，桌面可能要过几秒才刷新。") {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                    modifier = Modifier.fillMaxWidth().padding(14.dp)
                ) {
                    AppIcon.entries.forEach { option ->
                        val res = if (option == AppIcon.PORTRAIT) R.mipmap.ic_launcher_portrait_round else R.mipmap.ic_launcher_round
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier
                                .clip(RoundedCornerShape(14.dp))
                                .clickable {
                                    if (option != icon) {
                                        prefs.setIcon(option)
                                        icon = option
                                    }
                                }
                                .padding(6.dp)
                        ) {
                            Image(
                                painter = painterResource(res),
                                contentDescription = option.label,
                                modifier = Modifier
                                    .size(60.dp)
                                    .clip(CircleShape)
                                    .border(if (option == icon) 2.5.dp else 0.8.dp, if (option == icon) palette.accent else palette.hairline, CircleShape)
                            )
                            Text(
                                option.label,
                                fontSize = 12.sp,
                                fontWeight = if (option == icon) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (option == icon) palette.textPrimary else palette.textSecondary
                            )
                        }
                    }
                }
            }

            SettingsSection("通知", footer = "审批请求和回复提醒。") {
                SettingsRow(
                    title = "系统通知",
                    value = if (notificationsOn) "已开启" else "已关闭",
                    chevron = true,
                    onClick = {
                        context.startActivity(
                            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        )
                    }
                )
            }

            SettingsSection("关于", footer = "基于开源项目 BotArk（MIT 许可）。") {
                SettingsRow(title = "版本", value = version)
                SettingsDivider()
                SettingsRow(title = "已配对电脑", value = state.pairedDesktop?.hostName ?: "未配对")
                SettingsDivider()
                SettingsRow(
                    title = "官网",
                    value = "link.cn.com",
                    chevron = true,
                    onClick = {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://link.cn.com")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    }
                )
            }
        }
    }
}

@Composable
private fun SettingsSection(title: String, footer: String? = null, content: @Composable () -> Unit) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(16.dp)
    Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
        Text(title, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = palette.textSecondary, modifier = Modifier.padding(start = 4.dp))
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, shape)
        ) { content() }
        if (footer != null) {
            Text(footer, fontSize = 11.5.sp, color = palette.textTertiary, modifier = Modifier.padding(start = 4.dp))
        }
    }
}

@Composable
private fun SettingsDivider() {
    HorizontalDivider(thickness = 0.6.dp, color = ArkColors.current.hairline, modifier = Modifier.padding(start = 14.dp))
}

@Composable
private fun SettingsRow(
    title: String,
    value: String? = null,
    selected: Boolean = false,
    chevron: Boolean = false,
    onClick: (() -> Unit)? = null
) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 14.dp, vertical = 13.dp)
    ) {
        Text(title, fontSize = 14.sp, color = palette.textPrimary, modifier = Modifier.weight(1f))
        if (value != null) Text(value, fontSize = 13.sp, color = palette.textSecondary)
        if (selected) Icon(Icons.Rounded.Check, contentDescription = "已选", tint = palette.accent, modifier = Modifier.size(18.dp))
        if (chevron) Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, contentDescription = null, tint = palette.textTertiary, modifier = Modifier.size(18.dp))
    }
}
