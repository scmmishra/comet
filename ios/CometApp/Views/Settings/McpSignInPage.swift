import AuthenticationServices
import CometKit
import SwiftUI

// Opens the page of a sign-in this phone runs. The system hands the page's last link straight back to this session, so
// it never reaches the app's own link handler, which takes only pairing links.
struct McpSignInPage: ViewModifier {
    @Environment(\.webAuthenticationSession) private var session
    let store: CometStore

    func body(content: Content) -> some View {
        content.task(id: store.mcpSignIn?.link) {
            guard let running = store.mcpSignIn, let link = running.link else { return }
            let callback = try? await session.authenticate(using: link, callback: .customScheme(McpSignInAnswer.scheme), additionalHeaderFields: [:])
            store.finishMcpSignIn(running.name, callback: callback)
        }
    }
}
