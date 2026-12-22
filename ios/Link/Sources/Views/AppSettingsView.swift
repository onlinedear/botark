import SwiftUI
import UIKit
import UserNotifications

/// App-wide preferences, stored in UserDefaults and applied at the root view.
enum AppPreferences {
    static let appearanceKey = "link.appearance"
    static let languageKey = "link.language"

    enum Appearance: String, CaseIterable, Identifiable {
        case system, light, dark
        var id: String { rawValue }
        var colorScheme: ColorScheme? {
            switch self {
            case .system: return nil
            case .light: return .light
            case .dark: return .dark
            }
        }
        var label: String {
            switch self {
            case .system: return String(localized: "Match System")
            case .light: return String(localized: "Light")
            case .dark: return String(localized: "Dark")
            }
        }
    }

    enum Language: String, CaseIterable, Identifiable {
        case system, zhHans = "zh-Hans", en
        var id: String { rawValue }
        var label: String {
            switch self {
            case .system: return String(localized: "Match System")
            // Each language names itself, so it can be found from either UI language.
            case .zhHans: return "简体中文"
            case .en: return "English"
            }
        }
    }

    /// Which localization this launch is using (the language takes effect at launch).
    static var activeLanguage: Language {
        let raw = UserDefaults.standard.string(forKey: languageKey) ?? Language.system.rawValue
        return Language(rawValue: raw) ?? .system
    }

    /// Persists the choice in the standard `AppleLanguages` override, which iOS
    /// reads at the next launch (the same mechanism as Settings > Link > Language).
    static func setLanguage(_ language: Language) {
        UserDefaults.standard.set(language.rawValue, forKey: languageKey)
        if language == .system {
            UserDefaults.standard.removeObject(forKey: "AppleLanguages")
        } else {
            UserDefaults.standard.set([language.rawValue], forKey: "AppleLanguages")
        }
    }
}

/// The home screen icons. `nil` alternate name is the primary icon.
enum AppIconChoice: String, CaseIterable, Identifiable {
    case standard
    case portrait
    var id: String { rawValue }
    var alternateName: String? { self == .portrait ? "AppIconPortrait" : nil }
    var previewAsset: String { self == .portrait ? "IconPreviewPortrait" : "IconPreviewL" }
    var label: String { self == .portrait ? String(localized: "Portrait") : String(localized: "Link “L”") }

    @MainActor static var current: AppIconChoice {
        UIApplication.shared.alternateIconName == "AppIconPortrait" ? .portrait : .standard
    }
}

struct AppSettingsView: View {
    @Bindable var store: BotArkStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @AppStorage(AppPreferences.appearanceKey) private var appearance = AppPreferences.Appearance.system.rawValue
    @State private var language = AppPreferences.activeLanguage
    @State private var launchLanguage = AppPreferences.activeLanguage
    @State private var icon = AppIconChoice.current
    @State private var iconError: String?
    @State private var notificationStatus: UNAuthorizationStatus = .notDetermined

    private var version: String {
        let v = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "–"
        let b = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "–"
        return "\(v) (\(b))"
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(String(localized: "Appearance")) {
                    Picker(String(localized: "Theme"), selection: $appearance) {
                        ForEach(AppPreferences.Appearance.allCases) { option in
                            Text(option.label).tag(option.rawValue)
                        }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(ArkTheme.surface)
                }

                Section {
                    HStack(spacing: 14) {
                        ForEach(AppIconChoice.allCases) { choice in
                            iconTile(choice)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(ArkTheme.surface)
                } header: {
                    Text(String(localized: "App Icon"))
                } footer: {
                    if let iconError {
                        Text(iconError).foregroundStyle(ArkTheme.rose)
                    } else {
                        Text(String(localized: "Changes the icon on your Home Screen. iOS shows a confirmation when it switches."))
                    }
                }

                Section {
                    Picker(String(localized: "Language"), selection: $language) {
                        ForEach(AppPreferences.Language.allCases) { option in
                            Text(option.label).tag(option)
                        }
                    }
                    .onChange(of: language) { _, value in AppPreferences.setLanguage(value) }
                    .listRowBackground(ArkTheme.surface)
                } header: {
                    Text(String(localized: "Language"))
                } footer: {
                    if language != launchLanguage {
                        Text(String(localized: "Takes effect the next time you open Link. Swipe Link away in the app switcher, then open it again."))
                            .foregroundStyle(ArkTheme.amber)
                    } else {
                        Text(String(localized: "Match System follows the iPhone language."))
                    }
                }

                Section(String(localized: "Notifications")) {
                    HStack {
                        Text(String(localized: "Approval and Reply Alerts"))
                        Spacer()
                        Text(notificationLabel)
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(ArkTheme.surface)
                    Button(String(localized: "Open iPhone Settings for Link")) {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                    .listRowBackground(ArkTheme.surface)
                }

                Section(String(localized: "About")) {
                    LabeledContent(String(localized: "Version"), value: version)
                        .listRowBackground(ArkTheme.surface)
                    if let desktop = store.pairedDesktop {
                        LabeledContent(String(localized: "Paired Computer"), value: desktop.hostName)
                            .listRowBackground(ArkTheme.surface)
                    }
                    Link(destination: URL(string: "https://link.cn.com")!) {
                        LabeledContent(String(localized: "Website"), value: "link.cn.com")
                    }
                    .listRowBackground(ArkTheme.surface)
                    Link(destination: URL(string: "https://github.com/qybaihe/botark")!) {
                        LabeledContent(String(localized: "Open Source"), value: String(localized: "Based on BotArk · MIT"))
                    }
                    .listRowBackground(ArkTheme.surface)
                }
            }
            .scrollContentBackground(.hidden)
            .background(ArkTheme.canvas.ignoresSafeArea())
            .navigationTitle(String(localized: "Settings"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                }
            }
            .task { await refreshNotificationStatus() }
        }
        .preferredColorScheme(AppPreferences.Appearance(rawValue: appearance)?.colorScheme)
    }

    private var notificationLabel: String {
        switch notificationStatus {
        case .authorized, .provisional, .ephemeral: return String(localized: "On")
        case .denied: return String(localized: "Off")
        default: return String(localized: "Not Set")
        }
    }

    private func refreshNotificationStatus() async {
        notificationStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func iconTile(_ choice: AppIconChoice) -> some View {
        let selected = icon == choice
        return Button {
            guard !selected else { return }
            Task { await apply(choice) }
        } label: {
            VStack(spacing: 7) {
                Image(choice.previewAsset)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 64, height: 64)
                    .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 15, style: .continuous)
                            .strokeBorder(selected ? ArkTheme.ink : ArkTheme.hairline, lineWidth: selected ? 2.5 : 0.8)
                            .padding(-4)
                    )
                    .padding(4)
                Text(choice.label)
                    .font(ArkFont.medium(12))
                    .foregroundStyle(selected ? .primary : .secondary)
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func apply(_ choice: AppIconChoice) async {
        iconError = nil
        guard UIApplication.shared.supportsAlternateIcons else {
            iconError = String(localized: "This device does not support changing the app icon.")
            return
        }
        do {
            try await UIApplication.shared.setAlternateIconName(choice.alternateName)
            icon = choice
        } catch {
            iconError = error.localizedDescription
        }
    }
}
