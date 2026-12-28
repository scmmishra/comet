import Foundation

// These hold a server's secrets, so none of them can be encoded or saved. `OutboundMessage` writes the one message that
// sends them back.

public enum McpServerStatus: String, Sendable {
    case connected, failed, pending, disabled
    case needsAuth = "needs-auth"
    // A command that nothing has started yet.
    case notStarted = "not-started"
    case unknown
}

public enum McpServerForm: Sendable, Equatable {
    // `env` holds one `NAME=value` a line.
    case command(String, env: String)
    // `headers` holds one `Name: value` a line.
    case url(String, headers: String)
}

public struct McpTool: Decodable, Sendable, Equatable, Identifiable {
    public let name: String
    public let description: String

    public var id: String { name }
}

public struct McpServerListing: Decodable, Sendable, Equatable, Identifiable {
    public let name: String
    public let form: McpServerForm
    public let target: String
    public let enabled: Bool
    public let status: McpServerStatus
    public let tools: [McpTool]
    public let error: String?
    public let signedIn: Bool
    public let signingIn: Bool
    // Only the client that asked to sign in gets it.
    public let signInLink: String?

    public var id: String { name }

    private enum CodingKeys: String, CodingKey {
        case name, form, target, enabled, status, tools, error, signedIn, signingIn, signInLink
    }

    private enum FormKeys: String, CodingKey {
        case kind, command, env, url, headers
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let form = try c.nestedContainer(keyedBy: FormKeys.self, forKey: .form)
        self.form = try form.decode(String.self, forKey: .kind) == "url"
            ? .url(form.decode(String.self, forKey: .url), headers: form.decode(String.self, forKey: .headers))
            : .command(form.decode(String.self, forKey: .command), env: form.decode(String.self, forKey: .env))
        name = try c.decode(String.self, forKey: .name)
        target = try c.decode(String.self, forKey: .target)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        status = McpServerStatus(rawValue: try c.decode(String.self, forKey: .status)) ?? .unknown
        tools = try c.decode([McpTool].self, forKey: .tools)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        signedIn = try c.decode(Bool.self, forKey: .signedIn)
        signingIn = try c.decode(Bool.self, forKey: .signingIn)
        signInLink = try c.decodeIfPresent(String.self, forKey: .signInLink)
    }
}

// What the sign-in page sent back through the app's own link. Nil for any other link, such as a pairing one, so a page
// can start nothing else in the app.
public struct McpSignInAnswer: Sendable, Equatable {
    public static let scheme = "comet"
    public static let redirectURI = "comet://oauth/callback"

    public let state: String
    public let code: String?
    public let error: String?

    public init?(callback: URL) {
        guard var link = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              link.scheme?.lowercased() == Self.scheme, link.host?.lowercased() == "oauth", link.path == "/callback" else { return nil }
        // An authorization server writes a space as `+`, which `URLComponents` keeps.
        link.percentEncodedQuery = link.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        func value(_ name: String) -> String? { link.queryItems?.first { $0.name == name }?.value }
        guard let state = value("state") else { return nil }
        self.state = state
        code = value("code")
        error = value("error").map { value("error_description") ?? $0 }
    }
}

extension OutboundMessage {
    public static func mcpServersGet() throws -> String {
        try encodeJSON(["type": "mcp.servers.get"])
    }

    public static func mcpServerSave(previous: String?, name: String, form: McpServerForm, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "mcp.server.save"
            let previous: String?
            let name: String
            let form: [String: String]
            let reqId: String
        }
        let fields = switch form {
        case .command(let command, let env): ["kind": "command", "command": command, "env": env]
        case .url(let url, let headers): ["kind": "url", "url": url, "headers": headers]
        }
        return try encodeEncodable(Payload(previous: previous, name: name, form: fields, reqId: reqId))
    }

    public static func mcpServerEnable(_ name: String, enabled: Bool, reqId: String) throws -> String {
        struct Payload: Encodable {
            let type = "mcp.server.enable"
            let name: String
            let enabled: Bool
            let reqId: String
        }
        return try encodeEncodable(Payload(name: name, enabled: enabled, reqId: reqId))
    }

    public static func mcpServerRemove(_ name: String, reqId: String) throws -> String {
        try encodeJSON(["type": "mcp.server.remove", "name": name, "reqId": reqId])
    }

    public static func mcpServerStart(_ name: String, reqId: String) throws -> String {
        try encodeJSON(["type": "mcp.server.start", "name": name, "reqId": reqId])
    }

    public static func mcpServerSignOut(_ name: String, reqId: String) throws -> String {
        try encodeJSON(["type": "mcp.server.signOut", "name": name, "reqId": reqId])
    }

    // No request id: the core ties a sign-in to the client that asked, and a request id would hide that it is the one
    // whose connection dropped.
    public static func mcpServerSignIn(_ name: String) throws -> String {
        try encodeJSON(["type": "mcp.server.signIn", "name": name, "redirectUri": McpSignInAnswer.redirectURI])
    }

    public static func mcpServerSignInComplete(_ name: String, _ answer: McpSignInAnswer) throws -> String {
        try encodeJSON(["type": "mcp.server.signInComplete", "name": name, "state": answer.state, "code": answer.code, "error": answer.error].compactMapValues { $0 })
    }

    public static func mcpServerCancel(_ name: String) throws -> String {
        try encodeJSON(["type": "mcp.server.cancel", "name": name])
    }
}
