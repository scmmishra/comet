import Foundation

// The lists Settings shows in the demo, written as the core sends them.
enum DemoSettings {
    static let mcpServers: [McpServerListing] = decode("""
    [
      {"name": "figma", "form": {"kind": "url", "url": "https://mcp.figma.com/mcp", "headers": ""}, "target": "https://mcp.figma.com/mcp",
       "enabled": true, "status": "needs-auth", "tools": [], "signedIn": false, "signingIn": false},
      {"name": "github", "form": {"kind": "command", "command": "npx -y @modelcontextprotocol/server-github", "env": "GITHUB_TOKEN=demo"}, "target": "npx -y @modelcontextprotocol/server-github",
       "enabled": true, "status": "not-started", "tools": [], "signedIn": false, "signingIn": false},
      {"name": "linear", "form": {"kind": "url", "url": "https://mcp.linear.app/mcp", "headers": ""}, "target": "https://mcp.linear.app/mcp",
       "enabled": true, "status": "connected", "signedIn": true, "signingIn": false, "tools": [
         {"name": "list_issues", "description": "Lists the issues of a team or a project."},
         {"name": "create_issue", "description": "Creates an issue."},
         {"name": "add_comment", "description": "Adds a comment to an issue."}
       ]},
      {"name": "postgres", "form": {"kind": "command", "command": "postgres-mcp --read-only", "env": ""}, "target": "postgres-mcp --read-only",
       "enabled": true, "status": "failed", "error": "postgres-mcp: command not found", "tools": [], "signedIn": false, "signingIn": false},
      {"name": "sentry", "form": {"kind": "url", "url": "https://mcp.sentry.dev/mcp", "headers": ""}, "target": "https://mcp.sentry.dev/mcp",
       "enabled": false, "status": "disabled", "tools": [], "signedIn": false, "signingIn": false}
    ]
    """)

    static let skills: [SkillListing] = decode("""
    [
      {"name": "animate", "description": "Build an animation from scratch", "source": "emilkowalski/skills", "path": "/skills/animate", "agents": ["claude", "codex", "antigravity"]},
      {"name": "apple-design", "description": "Apple’s approach to interface design and fluid motion, for the web and for native apps", "source": "emilkowalski/skills", "path": "/skills/apple-design", "agents": ["claude"]},
      {"name": "humanizer", "description": "Rewrite text so it reads like the writer", "source": "blader/humanizer", "path": "/skills/humanizer", "agents": ["claude", "codex"]},
      {"name": "ship", "description": "Commit, push and open a pull request", "path": "/skills/ship", "agents": ["claude"]}
    ]
    """)

    static let plugins: [PluginListing] = decode("""
    [
      {"name": "linear", "kind": "installed", "source": "github:scmmishra/comet-linear", "title": "Linear", "version": "1.2.0", "update": "1.3.0", "description": "Your issues in a sidebar, with a thread for each.",
       "everywhere": false, "projects": ["/Users/shivam/scmmishra/desk"], "missing": [], "values": {"team": "Comet", "prompt": "Read the issue, then plan the fix.", "assigned": true, "order": "priority"}, "settings": [
         {"key": "team", "title": "Team", "type": "string", "required": true, "description": "The team whose issues show."},
         {"key": "prompt", "title": "First message", "type": "text", "description": "What a thread for an issue starts with."},
         {"key": "assigned", "title": "Only mine", "type": "boolean"},
         {"key": "order", "title": "Sort by", "type": "select", "options": ["priority", "updated", "created"]}
       ]},
      {"name": "notes", "kind": "local", "title": "Notes", "description": "A panel for notes about a project.", "everywhere": true, "projects": [], "settings": [], "values": {}, "missing": []},
      {"name": "sentry", "kind": "installed", "source": "comet-sentry", "title": "Sentry", "version": "0.4.1", "everywhere": false, "projects": [], "missing": ["token"], "values": {},
       "settings": [{"key": "token", "title": "Token", "type": "string", "required": true}]}
    ]
    """)

    private static func decode<T: Decodable>(_ json: String) -> [T] {
        do { return try JSONDecoder().decode([T].self, from: Data(json.utf8)) } catch { preconditionFailure("The demo settings do not decode: \(error)") }
    }
}
