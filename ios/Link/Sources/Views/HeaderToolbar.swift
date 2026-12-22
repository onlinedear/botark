import SwiftUI

/// The home screen header as standard system toolbar items.
///
/// Standard items let iPhone Duo place Add / Scan on the side bar under the
/// status bar, while a regular iPhone keeps them at the top right (HIG:
/// Designing for iPhone Duo, "Vertical controls": don't override the default
/// bar placement). Each button has a title and a symbol, so the system can
/// pick the form for the context and use the title in overflow menus.
///
/// Toolbar builders cannot branch on availability, so the iOS 27 variant
/// (visibility priority, no glass behind the brand) is a separate builder.
struct HeaderToolbar<Leading: View>: ViewModifier {
    @ViewBuilder let leading: () -> Leading
    let onAdd: () -> Void
    let onScan: () -> Void
    let onSettings: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 27.0, *) {
            content.toolbar { modern }
        } else if #available(iOS 26.0, *) {
            content.toolbar { glass }
        } else {
            content.toolbar { legacy }
        }
    }

    private var addButton: some View {
        Button(action: onAdd) {
            Label(String(localized: "Add Standalone Agent"), systemImage: "plus")
        }
    }

    private var scanButton: some View {
        Button(action: onScan) {
            Label(String(localized: "Scan to Pair"), systemImage: "qrcode.viewfinder")
        }
    }

    private var settingsButton: some View {
        Button(action: onSettings) {
            Label(String(localized: "Settings"), systemImage: "gearshape")
        }
    }

    @available(iOS 27.0, *)
    @ToolbarContentBuilder
    private var modern: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { leading() }
            .sharedBackgroundVisibility(.hidden)
        ToolbarItemGroup(placement: .topBarTrailing) {
            addButton
            scanButton
        }
        // Settings is the least frequent: it is the one to fold into overflow first.
        ToolbarItem(placement: .topBarTrailing) { settingsButton }
            .visibilityPriority(.low)
        // Add is the frequent action: keep it when space runs out (HIG: prioritize frequently used items).
        .visibilityPriority(.high)
    }

    /// iOS 26: Liquid Glass bars, but no visibility priority yet.
    @available(iOS 26.0, *)
    @ToolbarContentBuilder
    private var glass: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { leading() }
            .sharedBackgroundVisibility(.hidden)
        ToolbarItemGroup(placement: .topBarTrailing) {
            addButton
            scanButton
        }
        ToolbarItem(placement: .topBarTrailing) { settingsButton }
    }

    @ToolbarContentBuilder
    private var legacy: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { leading() }
        ToolbarItemGroup(placement: .topBarTrailing) {
            addButton
            scanButton
        }
        ToolbarItem(placement: .topBarTrailing) { settingsButton }
    }
}
