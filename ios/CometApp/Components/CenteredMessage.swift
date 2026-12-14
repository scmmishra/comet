import SwiftUI

struct CenteredMessage<Action: View>: View {
    let title: String
    let message: String
    @ViewBuilder var action: Action

    var body: some View {
        VStack(spacing: 6) {
            Text(title)
                .font(.system(size: 19, weight: .semibold))
                .tracking(-0.38)
                .foregroundStyle(CometTheme.fg)
            Text(message)
                .font(.system(size: 15))
                .foregroundStyle(CometTheme.fg2)
            action
                .padding(.top, 16)
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 44)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension CenteredMessage where Action == EmptyView {
    init(title: String, message: String) {
        self.init(title: title, message: message) { EmptyView() }
    }
}
