import CometKit
import SwiftUI

// The header of every page of Home, so its title keeps its size and height from one page to the next.
struct HomeHeader<Trailing: View>: View {
    let title: String
    // The page of threads names the Mac, so it shows the Mac's icon with the connection's dot on it.
    var connection: ConnectionState? = nil
    var inSidebar = false
    // Only the Mac's name opens something. With none, the title is plain text.
    var onOpen: (() -> Void)? = nil
    // The wide layout shows the Mac's details in a popover under its name. The phone opens them in a sheet.
    var macPopover: (shown: Binding<Bool>, details: MacSheet)? = nil
    @ViewBuilder let trailing: Trailing

    private var height: CGFloat { inSidebar ? SidebarButton.touchTarget : 38 }

    var body: some View {
        // In the sidebar, the title centres on the button's circle and lines up with the Space panel's title across
        // the window. It starts at the project titles' margin.
        HStack(spacing: inSidebar ? 8 : 10) {
            heading
                .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .frame(minHeight: height)
        .padding(.leading, inSidebar ? 22 : 20)
        .padding(.trailing, inSidebar ? SidebarButton.targetInset : 16)
        .padding(.top, inSidebar ? SidebarButton.targetInset : 6)
        .padding(.bottom, 4)
    }

    @ViewBuilder private var heading: some View {
        if let macPopover {
            Button { macPopover.shown.wrappedValue = true } label: { label(opens: true) }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .popover(isPresented: macPopover.shown, arrowEdge: .top) { macPopover.details.popoverSurface() }
        } else if let onOpen {
            Button(action: onOpen) { label(opens: true) }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
        } else {
            label(opens: false)
        }
    }

    private func label(opens: Bool) -> some View {
        HStack(spacing: 6) {
            if let connection {
                Image(systemName: "laptopcomputer")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(CometTheme.fg2)
                    .frame(width: 28, height: 20)
                    .overlay(alignment: .bottomTrailing) {
                        ConnectionDot(connection: connection, size: 8)
                            .padding(2)
                            .background(inSidebar ? CometTheme.side : CometTheme.home, in: Circle())
                            .offset(x: 2, y: 2)
                    }
                    .accessibilityHidden(true)
            }
            Text(title)
                .cometFont(22, weight: .bold)
                .tracking(-0.55)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(1)
            if opens {
                Image(systemName: "chevron.down")
                    .cometFont(12, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue(connection?.label() ?? "")
    }
}
