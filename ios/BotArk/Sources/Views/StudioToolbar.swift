import SwiftUI

/// One bar button: a title plus symbol, so the system can show the icon in the bar,
/// the title in overflow menus and VoiceOver, and move it to the side column on
/// iPhone Duo (HIG: Designing for iPhone Duo, "Vertical controls").
struct StudioBarAction: Identifiable {
    let id: String
    let title: String
    let systemImage: String
    var tint: Color? = nil
    var disabled = false
    /// Frequent actions stay visible when space runs out; rare ones fold first.
    var frequent = true
    let action: () -> Void
}

/// Page header as standard toolbar items: an optional Back button, a custom title
/// (icon, name, status) and trailing actions. Wraps the content in its own
/// NavigationStack, because these pages are swapped in by RootTabView rather than pushed.
struct StudioToolbar<Title: View>: ViewModifier {
    var onBack: (() -> Void)?
    @ViewBuilder let title: () -> Title
    var actions: [StudioBarAction] = []

    func body(content: Content) -> some View {
        NavigationStack {
            Group {
                if #available(iOS 27.0, *) {
                    content.toolbar { modern }
                } else if #available(iOS 26.0, *) {
                    content.toolbar { glass }
                } else {
                    content.toolbar { legacy }
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
        }
    }

    private var backButton: some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onBack?()
        } label: {
            Label(String(localized: "Back"), systemImage: "chevron.left")
        }
    }

    private func button(_ item: StudioBarAction) -> some View {
        Button(action: item.action) {
            Label(item.title, systemImage: item.systemImage)
        }
        .tint(item.tint)
        .disabled(item.disabled)
    }

    private var frequentActions: [StudioBarAction] { actions.filter(\.frequent) }
    private var rareActions: [StudioBarAction] { actions.filter { !$0.frequent } }

    @available(iOS 27.0, *)
    @ToolbarContentBuilder
    private var modern: some ToolbarContent {
        if onBack != nil {
            ToolbarItem(placement: .topBarLeading) { backButton }
        }
        ToolbarItem(placement: .topBarLeading) { title().fixedSize() }
            .sharedBackgroundVisibility(.hidden)
        // An empty group still draws an empty glass capsule, so add each only when it has buttons.
        if !frequentActions.isEmpty {
            ToolbarItemGroup(placement: .topBarTrailing) {
                ForEach(frequentActions) { button($0) }
            }
            .visibilityPriority(.high)
        }
        if !rareActions.isEmpty {
            ToolbarItemGroup(placement: .topBarTrailing) {
                ForEach(rareActions) { button($0) }
            }
            .visibilityPriority(.low)
        }
    }

    @available(iOS 26.0, *)
    @ToolbarContentBuilder
    private var glass: some ToolbarContent {
        if onBack != nil {
            ToolbarItem(placement: .topBarLeading) { backButton }
        }
        ToolbarItem(placement: .topBarLeading) { title().fixedSize() }
            .sharedBackgroundVisibility(.hidden)
        if !actions.isEmpty {
            ToolbarItemGroup(placement: .topBarTrailing) {
                ForEach(actions) { button($0) }
            }
        }
    }

    @ToolbarContentBuilder
    private var legacy: some ToolbarContent {
        if onBack != nil {
            ToolbarItem(placement: .topBarLeading) { backButton }
        }
        ToolbarItem(placement: .topBarLeading) { title().fixedSize() }
        if !actions.isEmpty {
            ToolbarItemGroup(placement: .topBarTrailing) {
                ForEach(actions) { button($0) }
            }
        }
    }
}

extension View {
    func studioToolbar<Title: View>(
        onBack: (() -> Void)? = nil,
        actions: [StudioBarAction] = [],
        @ViewBuilder title: @escaping () -> Title
    ) -> some View {
        modifier(StudioToolbar(onBack: onBack, title: title, actions: actions))
    }
}
