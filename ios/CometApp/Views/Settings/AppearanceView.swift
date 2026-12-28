import SwiftUI

struct AppearanceView: View {
    @Binding var appearance: Appearance

    private static let lightGround = Color(theme: \.home, inDark: false)
    private static let lightCard = Color(theme: \.card, inDark: false)
    private static let darkGround = Color(theme: \.home, inDark: true)
    private static let darkCard = Color(theme: \.card2, inDark: true)

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                ForEach(Appearance.allCases) { option in
                    Button {
                        appearance = option
                    } label: {
                        card(option)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(option == appearance ? .isSelected : [])
                }
            }
            Text("Auto switches between light and dark with your device. The color theme is the one you pick in Comet on your Mac.")
                .cometFont(13)
                .foregroundStyle(CometTheme.fg3)
                .padding(.horizontal, 16)
                .padding(.top, 20)
            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.sheet)
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func card(_ option: Appearance) -> some View {
        let selected = option == appearance
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(spacing: 10) {
            preview(option)
                .frame(height: 150)
                .clipShape(shape)
                .overlay(shape.strokeBorder(selected ? CometTheme.accent : CometTheme.separator, lineWidth: selected ? 2.5 : 0.5))
            Text(option.label)
                .cometFont(14.5, weight: .medium)
                .foregroundStyle(CometTheme.fg)
            ZStack {
                if selected {
                    Circle().fill(CometTheme.accentFill)
                    Image(systemName: "checkmark")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.white)
                } else {
                    Circle().strokeBorder(CometTheme.fg3, lineWidth: 1.5)
                }
            }
            .frame(width: 22, height: 22)
        }
        .frame(maxWidth: .infinity)
    }

    private func preview(_ option: Appearance) -> some View {
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                switch option {
                case .auto:
                    HStack(spacing: 0) { Self.lightGround; Self.darkGround }
                case .light:
                    Self.lightGround
                case .dark:
                    Self.darkGround
                }
                VStack(spacing: 0) {
                    bar(option, height: 16, radius: 5).padding(.top, 22)
                    bar(option, height: 60, radius: 10).padding(.top, 10)
                    bar(option, height: 16, radius: 5).padding(.top, 10)
                }
                .padding(.horizontal, proxy.size.width * 0.14)
            }
        }
    }

    private func bar(_ option: Appearance, height: CGFloat, radius: CGFloat) -> some View {
        let fill: AnyShapeStyle = switch option {
        case .auto: AnyShapeStyle(LinearGradient(stops: [.init(color: Self.lightCard, location: 0.5), .init(color: Self.darkCard, location: 0.5)], startPoint: .leading, endPoint: .trailing))
        case .light: AnyShapeStyle(Self.lightCard)
        case .dark: AnyShapeStyle(Self.darkCard)
        }
        return RoundedRectangle(cornerRadius: radius, style: .continuous)
            .fill(fill)
            .frame(height: height)
    }
}
