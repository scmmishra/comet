
use crate::core::Event;
use crate::protocol::CoreMessage;
use crate::shell::{CoreState, Comet};
use crate::subagent_detail::From;

type Scene = (&'static str, fn(&mut Comet));

pub const SCENES: &[Scene] = &[("thread", thread), ("subagents", subagents), ("subagents-lineage", subagents_lineage), ("subagent-running", subagent_running), ("subagent-waiting", subagent_waiting), ("subagent-done", subagent_done), ("subagent-failed", subagent_failed), ("subagent-deep", subagent_deep), ("subagent-earlier", subagent_earlier), ("subagent-loading", subagent_loading), ("context-popover", context_popover), ("models", models), ("models-other-agent", models_other_agent), ("models-missing-agent", models_missing_agent), ("models-new-tab", models_new_tab), ("start", start), ("worktree", worktree), ("review", review), ("terminal", terminal), ("composer-chips", composer_chips), ("palette", palette), ("plugin", plugin), ("panes", panes), ("settings", settings), ("devices", devices), ("settings-core", settings_core), ("settings-codex", settings_codex), ("settings-antigravity", settings_antigravity), ("settings-signing-in", settings_signing_in), ("models-signing-in", models_signing_in), ("settings-projects", settings_projects), ("settings-plugins", settings_plugins), ("settings-skills", settings_skills), ("settings-mcp", settings_mcp), ("settings-mcp-tools", settings_mcp_tools), ("settings-mcp-form", settings_mcp_form), ("settings-appearance", settings_appearance), ("settings-verdigris", settings_verdigris), ("settings-dracula", settings_dracula), ("extensions", extensions), ("extensions-skills", extensions_skills), ("stop-notice", stop_notice), ("branch-notice", branch_notice), ("branch-confirm", branch_confirm), ("markdown", markdown), ("file", file)];

fn feed(s: &mut Comet, messages: serde_json::Value) {
    for message in serde_json::from_value::<Vec<CoreMessage>>(messages).expect("the scene's messages decode") {
        s.receive(Event::Message(message)).expect("the scene has a tab");
    }
}

fn file(s: &mut Comet) {
    let path = std::env::var("COMET_SCENE_FILE").expect("COMET_SCENE_FILE names the scene's file");
    let scene: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("the scene's file reads")).expect("the scene's file is JSON");
    s.status = CoreState::Ready;
    s.now_ms = crate::format::now_ms();
    feed(s, scene["messages"].clone());
    let tab = s.workspace.active.clone().unwrap_or_default();
    for id in scene["open"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        s.threads.toggle(&tab, id);
    }
    if let Some(page) = scene["settings"].as_str() {
        s.open_settings(page);
    }
    if let Some(message) = scene["rewind"].as_str() {
        s.ask_rewind(&tab, message, "", &[]);
    }
    match scene["palette"].as_str() {
        Some("setups") => s.show_palette(vec![crate::palette::Page::Setups]),
        Some("root") => s.show_palette(Vec::new()),
        Some("files") => {
            let project = s.workspace.active_tab().map(|t| t.project.clone()).unwrap_or_default();
            s.show_palette(vec![crate::palette::Page::Files(project)]);
            s.sync_palette();
            for message in serde_json::from_value::<Vec<CoreMessage>>(scene["messages"].clone()).expect("the scene's messages decode") {
                if matches!(message, CoreMessage::FilesFound { .. }) {
                    s.receive(Event::Message(message)).expect("files need no folder");
                }
            }
        }
        _ => {}
    }
}

fn settings(s: &mut Comet) {
    models(s);
    s.picker = Default::default();
    s.open_settings("providers");
}

fn settings_projects(s: &mut Comet) {
    settings(s);
    feed(s, serde_json::json!([{ "type": "recent", "projects": ["/Users/me/code/web", "/Users/me/code/api"] }]));
    s.open_settings("projects");
}

fn devices(s: &mut Comet) {
    settings(s);
    s.open_settings("devices");
    let now = crate::format::now_ms();
    let state = serde_json::json!({
        "enabled": true, "stayAwakePluggedIn": true, "listening": true, "port": 7420, "addresses": ["100.88.1.9"],
        "tailscale": { "available": true, "dnsName": "mac.tailnet.ts.net", "ips": ["100.88.1.9"] },
        "devices": [
            { "id": "d1", "name": "Shivam's iPhone", "tailscaleNode": "iphone.tailnet.ts.net", "tailscaleUser": "shivam@example.com", "addedAt": now - 86_400_000.0, "lastSeenAt": now - 10_000.0, "connected": true },
            { "id": "d2", "name": "Travel iPad", "tailscaleNode": "ipad.tailnet.ts.net", "addedAt": now - 172_800_000.0, "lastSeenAt": now - 900_000.0, "connected": false }
        ],
        "pairing": {
            "code": "AB23-CD45", "uri": "comet://pair?host=mac.tailnet.ts.net&port=7420&code=AB23-CD45", "expiresAt": 1_700_000_120_000.0,
            "qr": { "size": 33, "modules": "111111100101100000110101001111111100000100001101100101000001000001101110101011101110010101001011101101110101100000110000001001011101101110101101110001101011101011101100000101000111101001100101000001111111101010101010101010101111111000000001101000110101100000000000101111100110011111010010001111100011111010010011010011101101101001111101111101111111101100111011010000101000101110110100101111011101001000111010001111101000010110011001011000101100000010001111001001101000111010011100001010011100010000111001011010110101111011101111011100100100100101000010010110000101001010111110010111111011101001101100110110110101101010000111100100000001010111010101100101111111110101110111010001110011010010000111101001110100110011101111001101100001110001101110100000000111110100000011100001000001110000001110101110111100110101000011111111011000000001001000010111110100011111111111100001000101101001101011110100000101010000110001111100011100101110101101100001110010111111010101110101001010111111101110011111101110101000001110101110101100100100000100110111110011101010100100111111101000011001011000100000010" },
            "pending": { "id": "pair-1", "name": "Shivam's iPhone", "confirmCode": "418 902", "tailscaleNode": "iphone.tailnet.ts.net", "tailscaleUser": "shivam@example.com", "remoteAddress": "100.88.1.15", "expiresAt": 1_700_000_060_000.0 }
        }
    });
    s.receive(Event::Message(CoreMessage::DevicesState { state: serde_json::from_value(state).expect("devices scene state decodes") })).expect("devices state needs no tab");
}

fn settings_core(s: &mut Comet) {
    settings(s);
    s.core_status = Some(crate::protocol::CoreStatus { pid: 4242, version: "0.7.1".into(), started_at: 0.0, active_turns: 2, clients: 2, draining: false, update: Some(crate::protocol::CoreUpdate { version: "0.8.0".into(), url: "https://github.com/scmmishra/comet/releases/tag/v0.8.0".into() }) });
    s.open_settings("core");
}

fn settings_plugins(s: &mut Comet) {
    settings(s);
    s.ask_install("github:someone/comet-plugin-linear".into());
    let plugins = serde_json::json!([
        { "name": "reviews", "kind": "installed", "source": "github:someone/comet-plugin-reviews", "title": "PR Reviews", "version": "1.2.0", "update": "1.3.0", "description": "Pull requests that wait for your review.", "everywhere": false, "projects": ["/Users/me/code/web"],
          "settings": [
            { "key": "repo", "title": "Repository", "type": "string", "required": true, "description": "owner/name on GitHub." },
            { "key": "base", "title": "Base branch", "type": "string", "default": "develop" },
            { "key": "context", "title": "Extra context", "type": "text", "description": "Added to every review thread." },
            { "key": "drafts", "title": "Show drafts", "type": "boolean", "default": false },
            { "key": "sort", "title": "Sort", "type": "select", "options": ["updated", "created"], "default": "updated" }
          ],
          "values": { "base": "develop", "drafts": false, "sort": "updated" }, "missing": ["repo"] },
        { "name": "support", "kind": "local", "everywhere": true, "projects": [], "settings": [], "values": {}, "missing": [], "error": "support needs Comet's plugin API ^2.0.0, and this Comet has 0.2.0. Update Comet or the plugin." }
    ]);
    s.take_plugins(serde_json::from_value(plugins).expect("the scene's plugins decode"), None);
}

fn settings_skills(s: &mut Comet) {
    settings(s);
    s.open_settings("skills");
    let skills = serde_json::json!([
        { "name": "animate", "description": "Build an animation from scratch, making the decisions in the order that determines whether it feels right.", "source": "emilkowalski/skills", "path": "/Users/me/.agents/skills/animate", "agents": ["claude", "codex", "antigravity"] },
        { "name": "review-animations", "description": "Reviews animation and motion code against a high craft bar.", "source": "emilkowalski/skills", "path": "/Users/me/.agents/skills/review-animations", "agents": ["claude", "codex"] },
        { "name": "agent-browser", "description": "Browser automation CLI for AI agents.", "source": "vercel-labs/agent-browser", "path": "/Users/me/.agents/skills/agent-browser", "agents": ["claude", "codex"] },
        { "name": "clove", "description": "Make worktrees with dependencies installed.", "path": "/Users/me/.claude/skills/clove", "agents": ["claude"] }
    ]);
    s.take_skills(serde_json::from_value(skills).expect("the scene's skills decode"), None);
}

fn settings_mcp(s: &mut Comet) {
    settings(s);
    s.open_settings("mcp");
    let url = |url: &str| serde_json::json!({ "kind": "url", "url": url, "headers": "" });
    let tool = |names: &[&str]| names.iter().map(|name| serde_json::json!({ "name": name, "description": format!("Runs {} in the workspace, with the filters and fields the agent asks for.", name.replace('_', " ")) })).collect::<Vec<_>>();
    let servers = serde_json::json!([
        { "name": "context7", "form": url("https://mcp.context7.com/mcp"), "target": "https://mcp.context7.com/mcp", "enabled": true, "status": "connected", "tools": tool(&["resolve-library-id", "get-library-docs"]), "signedIn": false, "signingIn": false },
        { "name": "github", "form": { "kind": "command", "command": "npx -y @modelcontextprotocol/server-github", "env": "GITHUB_TOKEN=ghp_example" }, "target": "npx -y @modelcontextprotocol/server-github", "enabled": true, "status": "not-started", "signedIn": false, "signingIn": false },
        { "name": "linear", "form": url("https://mcp.linear.app/mcp"), "target": "https://mcp.linear.app/mcp", "enabled": true, "status": "connected", "tools": tool(&["list_issues", "get_issue", "create_issue", "update_issue", "list_comments", "create_comment", "list_projects", "get_project", "create_project", "list_teams", "get_team", "list_users", "get_user", "list_issue_statuses", "list_issue_labels", "list_cycles", "search_documentation"]), "signedIn": true, "signingIn": false },
        { "name": "notion", "form": url("https://mcp.notion.com/mcp"), "target": "https://mcp.notion.com/mcp", "enabled": true, "status": "needs-auth", "signedIn": false, "signingIn": false },
        { "name": "figma", "form": url("https://mcp.figma.com/mcp"), "target": "https://mcp.figma.com/mcp", "enabled": true, "status": "needs-auth", "signedIn": false, "signingIn": true, "signInLink": "https://www.figma.com/oauth" },
        { "name": "sentry", "form": url("https://mcp.sentry.dev/mcp"), "target": "https://mcp.sentry.dev/mcp", "enabled": true, "status": "failed", "error": "MCP HTTP 502: Bad Gateway", "signedIn": false, "signingIn": false },
        { "name": "playwright", "form": { "kind": "command", "command": "npx @playwright/mcp", "env": "" }, "target": "npx @playwright/mcp", "enabled": false, "status": "disabled", "signedIn": false, "signingIn": false }
    ]);
    s.take_mcp_servers(serde_json::from_value(servers).expect("the scene's servers decode"), None, None);
}

fn settings_mcp_tools(s: &mut Comet) {
    settings_mcp(s);
    s.toggle_mcp_tools("linear");
}

fn settings_mcp_form(s: &mut Comet) {
    settings_mcp(s);
    let github = serde_json::from_value(serde_json::json!({ "name": "github", "form": { "kind": "command", "command": "npx -y @modelcontextprotocol/server-github", "env": "GITHUB_TOKEN=ghp_example" }, "target": "", "enabled": true, "status": "not-started", "signedIn": false, "signingIn": false })).expect("the scene's server decodes");
    s.open_mcp_form(Some(&github));
}

fn settings_appearance(s: &mut Comet) {
    settings(s);
    s.open_settings("appearance");
}

fn settings_verdigris(s: &mut Comet) {
    settings_in(s, crate::protocol::ColorTheme::Verdigris);
}

fn settings_dracula(s: &mut Comet) {
    settings_in(s, crate::protocol::ColorTheme::Dracula);
}

fn settings_in(s: &mut Comet, theme: crate::protocol::ColorTheme) {
    settings_appearance(s);
    if let Some(settings) = s.account.settings.as_mut() {
        settings.appearance.color_theme = theme;
    }
}

fn extensions(s: &mut Comet) {
    extensions_menu(s);
    s.show_extensions_list(crate::extensions::List::Mcp);
}

fn extensions_skills(s: &mut Comet) {
    extensions_menu(s);
    s.show_extensions_list(crate::extensions::List::Skills);
    let tab = s.workspace.active_tab().expect("the thread scene has a tab").clone();
    let skills: Vec<serde_json::Value> = (1..=50).map(|i| serde_json::json!({ "name": format!("skill-{i:02}"), "description": "", "ownProject": false, "group": "User", "path": format!("/Users/me/.claude/skills/skill-{i:02}/SKILL.md") })).collect();
    let message = serde_json::json!({ "type": "project", "project": tab.project, "part": "skills", "value": { "claude": skills } });
    feed(s, serde_json::json!([message]));
}

fn extensions_menu(s: &mut Comet) {
    thread(s);
    let agents = serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["mcp", "slash-commands"], "models": [] }] });
    feed(s, serde_json::json!([agents]));
    let tab = s.workspace.active_tab().expect("the thread scene has a tab").clone();
    s.open_extensions(&tab);
    let servers = serde_json::json!({ "type": "mcp", "project": tab.project, "agent": tab.agent, "servers": [
        { "name": "postgres", "status": "connected", "scope": "project", "ownProject": true, "target": "npx pg-mcp", "tools": 4, "toggleable": true },
        { "name": "github", "status": "connected", "scope": "user", "ownProject": false, "target": "npx github-mcp", "tools": 12, "toggleable": true },
        { "name": "linear", "status": "needs-auth", "scope": "user", "ownProject": false, "target": "https://mcp.linear.app/sse", "tools": 0, "toggleable": true },
        { "name": "files", "status": "failed", "scope": "user", "ownProject": false, "target": "npx files-mcp", "error": "spawn npx ENOENT", "toggleable": true },
        { "name": "sentry", "status": "disabled", "scope": "user", "ownProject": false, "target": "npx sentry-mcp", "tools": 0, "toggleable": true }
    ] });
    let skills = serde_json::json!({ "type": "project", "project": tab.project, "part": "skills", "value": { "claude": [
        { "name": "compact", "description": "Compact the context", "builtin": true, "ownProject": false, "group": "Claude Code" },
        { "name": "deploy", "description": "Deploys the web app to staging, then runs the smoke tests", "ownProject": true, "group": "project", "path": "/Users/me/code/web/.claude/skills/deploy/SKILL.md" },
        { "name": "pdf", "description": "Reads, fills and merges PDF files", "ownProject": false, "group": "User", "path": "/Users/me/.claude/skills/pdf/SKILL.md" },
        { "name": "figma:figma-use", "description": "Edits a Figma file through the plugin API", "ownProject": false, "group": "Plugin: figma" }
    ] } });
    feed(s, serde_json::json!([servers, skills]));
}

fn plugin(s: &mut Comet) {
    start(s);
    let item = |id: u64, title: &str, subtitle: &str, badge: Option<(&str, &str)>, selected: bool| {
        let mut ops = vec![
            serde_json::json!({ "op": "create", "id": id, "type": "item" }),
            serde_json::json!({ "op": "set", "id": id, "key": "title", "value": title }),
            serde_json::json!({ "op": "set", "id": id, "key": "subtitle", "value": subtitle }),
            serde_json::json!({ "op": "set", "id": id, "key": "selected", "value": selected }),
            serde_json::json!({ "op": "set", "id": id, "key": "onSelect", "value": { "handler": id } }),
            serde_json::json!({ "op": "insert", "parent": 2, "id": id }),
        ];
        if let Some((text, tint)) = badge {
            ops.push(serde_json::json!({ "op": "set", "id": id, "key": "badge", "value": { "text": text, "tint": tint } }));
        }
        ops
    };
    let mut ops = vec![
        serde_json::json!({ "op": "create", "id": 1, "type": "root" }),
        serde_json::json!({ "op": "create", "id": 2, "type": "list" }),
        serde_json::json!({ "op": "insert", "parent": 1, "id": 2 }),
        serde_json::json!({ "op": "create", "id": 20, "type": "root" }),
        serde_json::json!({ "op": "create", "id": 21, "type": "text" }),
        serde_json::json!({ "op": "set", "id": 21, "key": "tone", "value": "muted" }),
        serde_json::json!({ "op": "text", "id": 22, "text": "3 open, 1 urgent" }),
        serde_json::json!({ "op": "insert", "parent": 21, "id": 22 }),
        serde_json::json!({ "op": "insert", "parent": 20, "id": 21 }),
    ];
    ops.extend(item(10, "Priya Raman", "Refund for a double charge", Some(("Urgent", "red")), true));
    ops.extend(item(11, "Tom Becker", "Can't reset my password", Some(("2", "blue")), false));
    ops.extend(item(12, "Ana Souza", "Hi,\n\nExport to CSV is empty.\n\nThanks,\nAna", None, false));
    let messages = serde_json::json!([
        { "type": "plugin.ops", "plugin": "support", "reset": true, "ops": ops },
        { "type": "layout", "tabId": "tab", "layout": { "sidebar": { "id": "support.inbox", "title": "Inbox", "plugin": "support", "root": 1 }, "panels": [], "cards": [{ "id": "support.summary", "title": "Inbox", "plugin": "support", "root": 20 }] } }
    ]);
    feed(s, messages);
}

fn panes(s: &mut Comet) {
    plugin(s);
    s.toggle_panel();
}

fn palette(s: &mut Comet) {
    start(s);
    s.show_palette(Vec::new());
}

fn terminal(s: &mut Comet) {
    thread(s);
    s.new_terminal(&mut rune::Tx::default());
    let id = s.workspace.active_tab().and_then(|t| t.terminals.first()).map(|t| t.id.clone()).expect("a terminal");
    let output = "\x1b[1;32m➜\x1b[0m  \x1b[36mweb\x1b[0m \x1b[34mgit:(\x1b[31mmain\x1b[34m)\x1b[0m npm test\r\n\r\n \x1b[42;30m PASS \x1b[0m src/login.test.ts\r\n \x1b[41;37m FAIL \x1b[0m src/retry.test.ts\r\n   \x1b[31m● retry keeps the error\x1b[0m\r\n\r\nTests: \x1b[31m1 failed\x1b[0m, \x1b[32m1 passed\x1b[0m, 2 total\r\n╭───────────╮\r\n│ 日本語 ok │\r\n╰───────────╯\r\n\x1b[1;32m➜\x1b[0m  \x1b[36mweb\x1b[0m ";
    s.terminal_output(&id, output);
}

fn composer_chips(s: &mut Comet) {
    terminal(s);
    let answered = serde_json::json!({ "type": "session.event", "tabId": "tab", "event": { "kind": "item", "item": { "type": "question", "id": "q1", "requestId": "rq", "questions": [], "answered": true } } });
    feed(s, serde_json::json!([answered]));
    let id = s.workspace.active_tab().and_then(|t| t.terminals.first()).map(|t| t.id.clone()).expect("a terminal");
    let tx = &mut rune::Tx::default();
    s.add_terminal_output(&id, " FAIL  src/retry.test.ts\n   ● retry keeps the error", tx);
    s.add_terminal_output(&id, "Tests: 1 failed, 1 passed, 2 total", tx);
    s.drafts.put_after("tab", "Why does this fail?", &[]);
}

fn review(s: &mut Comet) {
    thread(s);
    feed(s, serde_json::json!([{ "type": "review", "tabId": "tab", "scope": "thread", "files": [
        { "path": "src/login.ts", "status": "modified", "additions": 2, "deletions": 1,
          "patch": "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,4 +1,5 @@\n export function retry() {\n-  setError(null)\n   send()\n+  setError(null)\n+  return true\n }\n" }
    ] }]));
    s.toggle_panel();
}

fn markdown(s: &mut Comet) {
    thread(s);
    s.open_file("tab", "README.md", None);
    let text = "# Web\n\nThe login form and its **retry** flow.\nA second line joins the first.\n\n## Run\n\n- `npm install`\n- `npm test`\n\n```sh\nnpm run dev\n```\n\n> Read [the guide](https://example.com) first.\n\n| Script | Does |\n| --- | --- |\n| dev | Serves the app |\n";
    feed(s, serde_json::json!([{ "type": "file", "project": "/Users/me/code/web", "path": "/Users/me/code/web/README.md", "file": { "path": "/Users/me/code/web/README.md", "text": text, "binary": false, "truncated": false } }]));
}

fn start(s: &mut Comet) {
    s.status = CoreState::Ready;
    let now = crate::format::now_ms();
    let messages = serde_json::json!([
        { "type": "recent", "projects": ["/Users/me/code/web", "/Users/me/code/api"] },
        { "type": "tabs", "active": "tab", "tabs": [{ "id": "tab", "title": "New thread", "project": "/Users/me/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] },
        { "type": "project", "project": "/Users/me/code/web", "part": "space", "value": { "name": "web", "root": "/Users/me/code/web", "branch": "main", "changes": {} } },
        { "type": "project", "project": "/Users/me/code/web", "part": "threads", "value": [
            { "id": "s1", "agent": "claude", "title": "Fix the login form", "updatedAt": now - 5.0 * 60_000.0, "project": "/Users/me/code/web" },
            { "id": "s2", "agent": "codex", "title": "Add a dark theme to the settings page", "branch": "comet/dark-theme", "updatedAt": now - 3.0 * 3_600_000.0, "project": "/Users/me/.comet/worktrees/web/dark-theme" },
            { "id": "s3", "agent": "claude", "title": "Speed up the build", "updatedAt": now - 2.0 * 86_400_000.0, "project": "/Users/me/code/web" }
        ] },
        { "type": "project", "project": "/Users/me/code/web", "part": "worktrees", "value": [
            { "path": "/Users/me/code/web", "branch": "main", "main": true },
            { "path": "/Users/me/.comet/worktrees/web/dark-theme", "branch": "comet/dark-theme", "main": false }
        ] }
    ]);
    feed(s, messages);
}

fn worktree(s: &mut Comet) {
    s.status = CoreState::Ready;
    let dir = "/Users/me/.comet/worktrees/web/dark-theme";
    let messages = serde_json::json!([
        { "type": "recent", "projects": ["/Users/me/code/web"] },
        { "type": "tabs", "active": "tab", "tabs": [{ "id": "tab", "title": "New thread", "project": dir, "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] },
        { "type": "project", "project": dir, "part": "space", "value": { "name": "dark-theme", "root": dir, "branch": "comet/dark-theme", "worktree": { "main": "/Users/me/code/web" }, "changes": { "files": 2, "additions": 12, "deletions": 3 } } },
        { "type": "project", "project": dir, "part": "worktrees", "value": [
            { "path": "/Users/me/code/web", "branch": "main", "main": true },
            { "path": dir, "branch": "comet/dark-theme", "main": false }
        ] }
    ]);
    feed(s, messages);
}

fn settings_codex(s: &mut Comet) {
    settings(s);
    s.show_settings_agent("codex");
}

fn settings_antigravity(s: &mut Comet) {
    settings(s);
    s.show_settings_agent("antigravity");
}

fn signing_in(s: &mut Comet) {
    let agents: Vec<serde_json::Value> = s.account.agents.iter().map(|a| serde_json::json!({ "id": a.id, "name": a.name, "state": "ready", "features": a.features, "models": [] })).collect();
    let mut agents = agents;
    agents[2] = serde_json::json!({ "id": "antigravity", "name": "Antigravity", "state": "signing-in", "signInLink": "https://accounts.google.com/o/oauth2/v2/auth?state=s", "features": ["delete", "install", "sign-in"], "models": [] });
    feed(s, serde_json::json!([{ "type": "agents", "agents": agents }]));
}

fn settings_signing_in(s: &mut Comet) {
    settings_antigravity(s);
    signing_in(s);
}

fn models_signing_in(s: &mut Comet) {
    models_missing_agent(s);
    signing_in(s);
}

fn agents(s: &mut Comet) {
    let modes = ["plan", "default", "acceptEdits", "auto", "bypassPermissions"];
    let codex_efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
    let messages = serde_json::json!([
        { "type": "settings", "settings": {
            "appearance": { "theme": "auto", "fontSize": 14 },
            "threads": { "agent": "claude", "followUp": "steer", "compactIdle": false },
            "agents": { "claude": { "model": "default", "permissionMode": "auto" }, "codex": { "model": "default", "effort": "medium", "permissionMode": "auto" }, "antigravity": { "model": "default", "permissionMode": "default" } },
            "projects": { "/Users/me/code/web": { "name": "Web", "color": "blue" } },
        } },
        { "type": "agents", "agents": [
            {
                "id": "claude", "name": "Claude Code", "state": "ready",
                "version": { "installed": "2.5.1", "latest": "2.5.3", "updateAvailable": true, "updatable": true },
                "account": { "email": "me@example.com", "organization": "Example", "plan": "max" },
                "features": ["steer", "rewind", "restore-files", "native-restore-files", "fork", "rename", "delete", "compact-idle"],
                "usage": { "windows": [{ "id": "five_hour", "label": "Session", "percent": 42, "resetsAt": "2030-01-01T10:00:00Z" }, { "id": "seven_day", "label": "This week", "percent": 18 }] },
                "models": [
                    { "value": "default", "label": "Default", "description": "The recommended model", "runs": "Opus 5.5", "efforts": ["low", "medium", "high", "xhigh", "max"], "defaultEffort": "high", "fast": true, "permissionModes": modes },
                    { "value": "sonnet", "label": "Sonnet", "description": "Fast and capable for everyday tasks", "runs": "Sonnet 5.5", "efforts": ["low", "medium", "high"], "fast": false, "permissionModes": modes },
                    { "value": "haiku", "label": "Haiku", "description": "Fastest for quick answers", "efforts": [], "fast": false, "permissionModes": ["default", "acceptEdits", "bypassPermissions"] },
                    { "value": "claude-opus-4-8", "label": "Opus 4.8", "description": "Older model", "efforts": ["high"], "fast": false, "permissionModes": modes, "older": true }
                ]
            },
            {
                "id": "codex", "name": "Codex", "state": "ready",
                "version": { "installed": "0.167.0", "updateAvailable": false, "updatable": false },
                "account": { "email": "me@example.com", "plan": "plus" },
                "features": ["steer", "rewind", "live-rewind", "fork", "rename", "delete"],
                "usage": { "windows": [{ "id": "primary", "label": "Session", "percent": 9 }, { "id": "secondary", "label": "This week", "percent": 31 }] },
                "models": [
                    { "value": "default", "label": "Default", "description": "Latest workhorse model for coding and everyday work.", "runs": "GPT-6.1-Sol", "efforts": codex_efforts, "defaultEffort": "low", "fast": true, "permissionModes": &modes[1..] },
                    { "value": "gpt-6.1-sol", "label": "GPT-6.1-Sol", "description": "Latest workhorse model for coding and everyday work.", "efforts": codex_efforts, "defaultEffort": "low", "fast": true, "permissionModes": &modes[1..] },
                    { "value": "gpt-6-astra", "label": "GPT-6-Astra", "description": "Frontier intelligence for the most demanding work.", "efforts": codex_efforts, "defaultEffort": "low", "fast": true, "permissionModes": &modes[1..] },
                    { "value": "gpt-6-luna", "label": "GPT-6-Luna", "description": "Fast and affordable model for easier tasks.", "efforts": ["low", "medium", "high"], "defaultEffort": "medium", "fast": true, "permissionModes": &modes[1..] }
                ]
            },
            { "id": "antigravity", "name": "Antigravity", "state": "missing", "problem": "Install it to use the models of your Google account.", "features": ["delete", "install", "sign-in"], "models": [] }
        ] }
    ]);
    feed(s, messages);
}

fn models(s: &mut Comet) {
    thread(s);
    agents(s);
    s.toggle_picker();
}

fn models_other_agent(s: &mut Comet) {
    models(s);
    let session = serde_json::json!({ "type": "thread.session", "tabId": "tab", "sessionId": "s1", "agent": "claude" });
    feed(s, serde_json::json!([session]));
    let working = serde_json::json!({ "type": "session.event", "tabId": "tab", "event": { "kind": "status", "busy": true } });
    feed(s, serde_json::json!([working]));
    s.view_agent("codex");
}

fn models_missing_agent(s: &mut Comet) {
    models(s);
    s.view_agent("antigravity");
}

fn models_new_tab(s: &mut Comet) {
    start(s);
    agents(s);
    s.toggle_picker();
    s.view_agent("codex");
}

fn stop_notice(s: &mut Comet) {
    thread(s);
    let since = s.now_ms - 20_000.0;
    let messages = serde_json::json!([
        { "type": "session.event", "tabId": "tab", "event": { "kind": "stopping", "since": since, "unresponsive": true } },
        { "type": "session.event", "tabId": "tab", "event": { "kind": "retry", "attempt": 2, "maxRetries": 10, "delayMs": 1_500, "error": "The API is overloaded (529)." } }
    ]);
    feed(s, messages);
}

fn branch_notice(s: &mut Comet) {
    thread(s);
    let messages = serde_json::json!([
        { "type": "thread.branch", "tabId": "tab", "branch": "login" },
        { "type": "session.event", "tabId": "tab", "event": { "kind": "item", "item": { "type": "question", "id": "q1", "requestId": "rq", "questions": [], "answered": true } } }
    ]);
    feed(s, messages);
    s.drafts.put_after("tab", "Now update the changelog", &[]);
}

fn branch_confirm(s: &mut Comet) {
    branch_notice(s);
    s.restore_branch("tab");
}

fn thread(s: &mut Comet) {
    s.status = CoreState::Ready;
    let now = crate::format::now_ms();
    let at = |ago_s: f64| now - ago_s * 1000.0;
    s.now_ms = now;
    let messages = serde_json::json!([
        { "type": "tabs", "active": "tab", "tabs": [{ "id": "tab", "title": "Fix the login form", "project": "/Users/me/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] },
        { "type": "session.history", "tabId": "tab", "items": [
            { "type": "user", "id": "u1", "text": "The login form loses its error message after a retry. Can you fix it?", "at": at(125.0) },
            { "type": "thinking", "id": "th1", "text": "**Reading the form**", "kind": "thought", "label": "Reading the form" },
            { "type": "tool", "id": "t1", "name": "Read", "summary": "src/login.ts", "result": { "output": "…", "isError": false }, "kind": "read", "label": "Read src/login.ts" },
            { "type": "tool", "id": "t2", "name": "Bash", "summary": "npm test", "result": { "output": "1 failed", "isError": true }, "kind": "command", "label": "Failed npm" },
            { "type": "tool", "id": "t2b", "name": "Bash", "summary": "npm run e2e", "result": { "output": "Stopped", "isError": true, "stopped": true }, "kind": "command", "label": "Stopped npm" },
            { "type": "tool", "id": "t3", "name": "Edit", "summary": "src/login.ts", "file": "src/login.ts", "edits": [{ "before": "setError(null)\nretry()", "after": "retry()" }], "kind": "edit", "label": "Edited src/login.ts" },
            { "type": "text", "id": "x1", "text": "The retry cleared the error before it ran. I moved the reset **after** the retry, so a failed retry keeps its message.\n\n```ts\nretry()\n```", "done": true, "at": at(65.0) },
            { "type": "result", "id": "r1", "durationMs": 63_000.0, "isError": false },
            { "type": "changes", "id": "ch1", "files": [{ "path": "src/login.ts", "status": "modified", "additions": 3, "deletions": 1 }] },
            { "type": "compaction", "id": "c1", "status": "done", "preTokens": 180_000.0, "postTokens": 32_000.0 },
            { "type": "user", "id": "u2", "text": "Now add a test for it. Yes, in phases. The old app stays the shipped one until the last phase. Each phase should end with something that runs, so we can stop between them.", "at": at(25.0), "steered": true },
            { "type": "tool", "id": "t4", "name": "Bash", "summary": "npm test -- login", "kind": "command", "label": "Running npm" },
            { "type": "user", "id": "u3", "text": "Use the fake timer.", "at": at(5.0), "steered": true, "waiting": true },
            { "type": "permission", "id": "p1", "requestId": "r1", "tool": "Bash", "kind": "command", "detail": "rm -rf dist && npm run build", "reason": "It deletes the build folder", "allowSession": true }
        ] },
        { "type": "session.event", "tabId": "tab", "event": { "kind": "status", "busy": true } },
        { "type": "session.event", "tabId": "tab", "event": { "kind": "context", "reading": {
            "percent": 38.0,
            "tokens": 76_000.0,
            "maxTokens": 200_000.0,
            "model": "claude-opus-4-6",
            "categories": [
                { "id": "system_prompt", "name": "System prompt", "tokens": 6_000.0, "kind": "used" },
                { "id": "system_tools", "name": "System tools", "tokens": 4_000.0, "kind": "used" },
                { "id": "mcp_tools", "name": "MCP tools", "tokens": 3_000.0, "kind": "used" },
                { "id": "memory_files", "name": "Memory files", "tokens": 2_000.0, "kind": "used" },
                { "id": "messages", "name": "Messages", "tokens": 61_000.0, "kind": "used" },
                { "id": "autocompact_buffer", "name": "Autocompact buffer", "tokens": 33_000.0, "kind": "buffer" }
            ],
            "autoCompactThreshold": 167_000.0,
            "autoCompactEnabled": true,
            "last": { "inputTokens": 42_000.0, "cachedInputTokens": 34_000.0, "cacheWriteTokens": 2_000.0, "outputTokens": 1_350.0 },
            "total": { "inputTokens": 148_000.0, "cachedInputTokens": 112_000.0, "outputTokens": 6_200.0, "costUsd": 0.48 }
        } } },
        { "type": "usage", "usage": { "windows": [{ "id": "five_hour", "label": "Five hours", "percent": 42.0 }, { "id": "seven_day", "label": "Week", "percent": 12.0 }] } },
        { "type": "session.event", "tabId": "tab", "event": { "kind": "item", "item": { "type": "question", "id": "q1", "requestId": "rq", "questions": [
            { "header": "Tests", "question": "Which kind of test should I add?", "options": [{ "label": "Unit test", "description": "Fast, mocks the network" }, { "label": "End-to-end test" }], "multiSelect": false }
        ] } } },
        { "type": "queue", "tabId": "tab", "messages": [{ "id": "m1", "text": "Then update the changelog, and keep each line short so the release notes read well on GitHub.\n\nAfter that, bump the version in native/Cargo.toml and push to main." }], "held": false },
        { "type": "project", "project": "/Users/me/code/web", "part": "space", "value": { "name": "web", "root": "/Users/me/code/web", "branch": "fix-login", "upstream": { "ahead": 2, "behind": 0 },
            "changes": { "files": 1, "additions": 3, "deletions": 1 },
            "pr": { "number": 42, "title": "Keep the login error after a retry", "url": "https://example.com/pr/42", "state": "OPEN", "draft": false, "checks": { "passed": 3, "failed": 1, "pending": 0 } } } },
        { "type": "project", "project": "/Users/me/code/web", "part": "commands", "value": [
            { "id": "c1", "terminal": "command-c1", "name": "web", "command": "bun run dev", "group": "Dev", "run": { "state": "running" } },
            { "id": "c2", "terminal": "command-c2", "name": "worker", "command": "bun run worker", "group": "Dev", "run": { "state": "idle" } },
            { "id": "c3", "terminal": "command-c3", "name": "Tests", "command": "bun test", "run": { "state": "failed", "code": 1 } }
        ] },
        { "type": "session.event", "tabId": "tab", "event": { "kind": "subagent", "subagent": { "id": "a1", "description": "Find the login tests", "type": "Explore", "status": "running", "background": false, "startedAt": at(12.0), "toolUses": 3, "items": [] } } },
        { "type": "session.rows", "tabId": "tab", "rows": [
            { "type": "item", "id": "u1" },
            { "type": "fold", "id": "fold:u1", "rows": [{ "type": "group", "id": "group:th1", "steps": ["th1", "t1", "t2", "t2b", "t3"], "live": false, "summary": "Read a file, ran a command, and changed a file", "kind": "other" }], "durationMs": 63_000.0, "stopped": false },
            { "type": "item", "id": "x1" },
            { "type": "item", "id": "ch1" },
            { "type": "item", "id": "c1" },
            { "type": "item", "id": "u2" },
            { "type": "working", "id": "working:u2", "since": at(25.0) },
            { "type": "group", "id": "group:t4", "steps": ["t4"], "live": true, "summary": "Ran a command", "kind": "command" },
            { "type": "item", "id": "u3" }
        ] }
    ]);
    feed(s, messages);
    let background = serde_json::json!({ "type": "session.event", "tabId": "tab", "event": { "kind": "background", "tasks": [{ "id": "b1", "label": "npm run dev", "startedAt": now - 95_000.0 }] } });
    feed(s, serde_json::json!([background]));
    s.threads.toggle("tab", "fold:u1");
    s.threads.toggle("tab", "group:th1");
    s.threads.toggle("tab", "t3");
}

fn subagents(s: &mut Comet) {
    start(s);
    let now = crate::format::now_ms();
    // The seconds are how long ago it started and, once it ended, how long it took.
    let subagent = |id: &str, parent: Option<&str>, agent: Option<&str>, title: &str, status: &str, asks: Option<&str>, [ago, took]: [f64; 2]| {
        let started = now - ago * 1000.0;
        serde_json::json!({
            "id": id, "parentId": parent, "description": title, "agent": agent, "status": status, "asks": asks, "background": true,
            "startedAt": started, "endedAt": (status != "running").then_some(started + took * 1000.0), "toolUses": 3, "items": [],
        })
    };
    let (claude, codex, antigravity) = (Some("claude"), Some("codex"), Some("antigravity"));
    let mut this_turn = [
        subagent("f", None, None, "Find the login tests", "completed", None, [130.0, 31.0]),
        subagent("r", None, codex, "Review the retry fix", "running", None, [124.0, 0.0]),
        subagent("d", Some("r"), antigravity, "Check the docs for the retry API and list every breaking change", "running", Some("Which version should I check?"), [98.0, 0.0]),
        subagent("c", Some("d"), codex, "Read the changelog", "completed", None, [90.0, 9.0]),
        subagent("c2", Some("c"), claude, "Read the wire tests", "completed", None, [89.0, 5.0]),
        subagent("c3", Some("c2"), codex, "Refactor core/src/desktop/thread-rows.ts and core/src/desktop/thread-rows.test.ts so closed-turn prefix caching survives a session.rows.patch", "completed", None, [88.0, 2.0]),
        subagent("s", Some("r"), claude, "Run the login tests on Safari", "failed", None, [80.0, 52.0]),
        subagent("o", None, antigravity, "Compare with the old form", "stopped", None, [70.0, 15.0]),
        subagent("ar", None, claude, "راجع إصلاح إعادة المحاولة في نموذج تسجيل الدخول", "failed", None, [60.0, 52.0]),
        subagent("b", None, codex, "Run the full test suite", "running", None, [7477.0, 0.0]),
        subagent("b1", Some("b"), claude, "Install the dependencies", "completed", None, [7470.0, 22.0]),
    ];
    let earlier = [
        subagent("e1", None, codex, "Fix the tests", "completed", None, [9000.0, 3599.0]),
        subagent("e2", Some("e1"), codex, "Fix the flaky one", "completed", None, [8900.0, 20.0]),
        subagent("e3", None, antigravity, "Publish the package", "failed", None, [9100.0, 8.0]),
        subagent("e4", None, claude, "Bump the version", "completed", None, [9200.0, 5.0]),
        subagent("e5", None, codex, "Lint the docs", "stopped", None, [9300.0, 11.0]),
    ];
    let tool = |id: &str, label: &str| serde_json::json!({ "type": "tool", "id": id, "kind": "read", "name": "Read", "summary": "", "label": label });
    let details = serde_json::json!({
        "r": { "model": "GPT-6-Sol", "effort": "medium", "role": "review", "prompt": "Review the retry fix in src/login.ts. Check that the error stays after a retry, and that the docs for the retry API still match. Run the login tests on Safari too. Report each problem with its file and line.",
            "items": [tool("1", "Read src/login.ts"), tool("2", "Ran git diff main -- src/login.ts"), tool("3", "Handed a task to Antigravity: Check the docs for the retry API")] },
        "d": { "model": "Gemini Neon", "effort": "high", "role": "research", "asks": "The docs have a page for 2.3 and a page for 2.4. Which one should I check?", "prompt": "Check the docs for the retry API and list every breaking change since 2.0.", "items": [tool("1", "Read docs/retry.md")] },
        "c": { "prompt": "Read CHANGELOG.md and list the entries that mention retry.", "items": [tool("1", "Read CHANGELOG.md"), { "type": "text", "id": "2", "text": "Four entries mention `retry`: 2.0, 2.1, 2.3 and 2.4.", "done": true }] },
        "s": { "model": "Sonnet 5.6", "dir": "/Users/me/.comet/worktrees/web/run-the-login-tests-on-safari-with-the-new-retry-9f8e7d6c", "branch": "comet/run-the-login-tests-on-safari-with-the-new-retry-9f8e7d6c-5b4a-4c3d-8e2f", "prompt": "Run the login tests on Safari.",
            "items": [tool("1", "Ran npx playwright test login --project=webkit"), { "type": "error", "id": "2", "message": "Claude Code stopped with an API error: 529 Overloaded." }] },
        "c3": { "model": "gpt-6.3-astra", "effort": "max", "toolUses": 2311, "items": [{ "type": "changes", "id": "1", "files": [
            { "path": "core/src/desktop/thread-rows.ts", "status": "modified", "additions": 12840, "deletions": 9311 },
            { "path": "core/test/golden/traces/antigravity/2026-12-14T09-41-22Z-subagent-forced-stop-with-low-priority-system-notice.trace.jsonl", "status": "added", "additions": 1, "deletions": 0 }] }] },
    });
    for subagent in &mut this_turn {
        for (field, value) in details[subagent["id"].as_str().unwrap_or_default()].as_object().into_iter().flatten() {
            subagent[field] = value.clone();
        }
    }
    let events = this_turn.into_iter().map(|subagent| serde_json::json!({ "kind": "subagent", "subagent": subagent })).chain([serde_json::json!({ "kind": "subagents.earlier", "subagents": earlier })]);
    feed(s, events.map(|event| serde_json::json!({ "type": "session.event", "tabId": "tab", "event": event })).collect());
}

fn subagents_lineage(s: &mut Comet) {
    subagents(s);
    s.lineage.show();
}

fn detail(s: &mut Comet, id: &str, from: From) {
    subagents(s);
    s.open_subagent("tab", id, from);
}

fn subagent_running(s: &mut Comet) {
    detail(s, "r", From::Card);
}

fn subagent_waiting(s: &mut Comet) {
    detail(s, "d", From::Card);
}

fn subagent_done(s: &mut Comet) {
    detail(s, "c", From::Card);
}

fn subagent_failed(s: &mut Comet) {
    detail(s, "s", From::Menu);
}

fn subagent_deep(s: &mut Comet) {
    detail(s, "c3", From::Menu);
}

fn subagent_loading(s: &mut Comet) {
    detail(s, "e1", From::Menu);
}

fn subagent_earlier(s: &mut Comet) {
    subagent_loading(s);
    let loaded = serde_json::json!({ "id": "e1", "description": "Fix the tests", "status": "completed", "startedAt": 0.0, "prompt": "Fix the tests.", "items": [{ "type": "text", "id": "1", "text": "All of them pass.", "done": true }] });
    feed(s, serde_json::json!([{ "type": "subagent.loaded", "tabId": "tab", "subagent": loaded, "reqId": "r-1" }]));
}

fn context_popover(s: &mut Comet) {
    thread(s);
    let agents = serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["mcp", "slash-commands"], "models": [] }] });
    feed(s, serde_json::json!([agents]));
    s.meters.open_context("tab");
}
