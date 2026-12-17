import CometKit
import SwiftUI

struct HomeHeader: View {
    let macName: String
    let connection: ConnectionState
    let connectedLabel: String
    // A Mac that removed this iPhone has nothing left to show.
    let onOpenMac: (() -> Void)?
    var onHideSidebar: (() -> Void)? = nil
    // The wide layout shows the Mac's details in a popover under its name. The phone opens them in a sheet.
    var macPopover: (shown: Binding<Bool>, details: MacSheet)? = nil
    var phoneUtility: HomeTopUtilityPill? = nil

    // In the sidebar, the name centres on the button's circle and lines up with the Space panel's title across the
    // window. It starts at the project titles' margin.
    private static let sidebarSide: CGFloat = 22
    private static let titleHeight: CGFloat = 28
    private static var sidebarTop: CGFloat { SidebarButton.inset + (SidebarButton.size - titleHeight) / 2 }

    var body: some View {
        if let onHideSidebar {
            HStack(alignment: .top, spacing: 8) {
                details
                SidebarButton(action: onHideSidebar)
                    .padding(.top, SidebarButton.targetInset)
            }
            .padding(.trailing, SidebarButton.targetInset)
        } else if let phoneUtility {
            HStack(alignment: .center, spacing: 10) {
                details
                phoneUtility
                    .padding(.trailing, 16)
            }
        } else {
            details
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let macPopover {
                Button { macPopover.shown.wrappedValue = true } label: { title }
                    .buttonStyle(.plain)
                    .hoverEffect(.highlight)
                    .popover(isPresented: macPopover.shown, arrowEdge: .top) { macPopover.details.popoverSurface() }
            } else if let onOpenMac {
                Button(action: onOpenMac) { title }
                    .buttonStyle(.plain)
                    .hoverEffect(.highlight)
            } else {
                title
            }

            ConnectionStatusLine(connection: connection, connectedLabel: connectedLabel)
                .padding(.leading, 31)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, onHideSidebar == nil ? 20 : Self.sidebarSide)
        .padding(.trailing, detailsTrailing)
        .padding(.top, onHideSidebar == nil ? 6 : Self.sidebarTop)
        .padding(.bottom, 4)
    }

    private var detailsTrailing: CGFloat {
        if onHideSidebar != nil { return Self.sidebarSide }
        return phoneUtility == nil ? 20 : 0
    }

    private var title: some View {
        HStack(spacing: 9) {
            Image(systemName: "laptopcomputer")
                .cometFont(17, weight: .medium)
                .foregroundStyle(CometTheme.fg2)
            Text(macName)
                .cometFont(22, weight: .bold)
                .frame(minHeight: onHideSidebar == nil ? nil : Self.titleHeight)
                .tracking(-0.55)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(1)
            Image(systemName: "chevron.down")
                .cometFont(12, weight: .semibold)
                .foregroundStyle(CometTheme.fg3)
        }
        .contentShape(Rectangle())
    }
}
