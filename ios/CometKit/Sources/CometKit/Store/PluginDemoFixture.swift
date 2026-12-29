import Foundation

@MainActor
enum PluginDemoFixture {
    private static let supportTab = "ws-support"
    private static let reviewsTab = "ws-reviews"

    static func populate(into store: CometStore, project: String, now: Date) {
        store.tabs += [
            TabInfo(id: supportTab, title: "Chatwoot Support", project: project, agent: .claude, model: "claude-opus-5-5"),
            TabInfo(id: reviewsTab, title: "PR Reviews", project: project, agent: .codex, model: "gpt-5-codex"),
        ]
        for id in [supportTab, reviewsTab] {
            store.sessions.mutate(id) { $0.history = .loaded }
        }
        store.plugins.setContributions(project: project, plugins: PluginContributions(
            panels: [PluginEntry(id: "reviews.branch-guide", title: "Branch guide")],
            setups: [
                PluginEntry(id: "chatwoot.chatwoot", title: "Chatwoot Support"),
                PluginEntry(id: "reviews.reviews", title: "PR Reviews"),
            ],
            commands: [
                PluginCommand(id: "chatwoot.refresh", title: "Refresh inbox"),
                PluginCommand(id: "reviews.open-pr", title: "Open PR", input: "PR number or URL"),
            ]
        ))
        store.plugins.setSetups([
            ProjectSetup(project: project, id: "chatwoot.chatwoot", title: "Chatwoot Support", sidebar: "chatwoot.inbox"),
            ProjectSetup(project: project, id: "releases.releases", title: "Releases", sidebar: "releases.list"),
            ProjectSetup(project: project, id: "reviews.reviews", title: "PR Reviews", sidebar: "reviews.inbox"),
        ])
        populateSupport(store.plugins, now: now)
        populateReviews(store.plugins)
    }

    private static func populateSupport(_ plugins: PluginStore, now: Date) {
        let inbox = list(1, items: [
            ["title": .string("#4821 Maya Patel"), "subtitle": .string("Billing export times out"),
             "selected": .bool(true), "badge": badge("2", "blue"), "onSelect": handler(1)],
            ["title": .string("#4819 David Kim"), "subtitle": .string("SSO callback 500"),
             "badge": badge("Urgent", "orange"), "onSelect": handler(2)],
        ])
        let conversation = node(20, "messages", ["items": .array([
            message("m1", author: "Maya Patel", text: "Our billing export times out every time we pick a full year.", at: now - 1500, ["incoming": .bool(true)]),
            message("m2", author: "Sam Lee", text: "Reproduced with 40k invoices. The export runs inside the request.", at: now - 1200, ["kind": .string("note")]),
            message("m3", author: "Sam Lee", text: "Thanks Maya. We found the cause and are working on a fix. Exporting one quarter at a time works until then.", at: now - 900, ["incoming": .bool(false)]),
            message("m4", text: "Sam Lee set the priority to high", at: now - 840, ["kind": .string("activity")]),
        ])])
        let links = list(30, items: [
            ["title": .string("Open conversation #4821"), "href": .string("https://app.chatwoot.com/app/accounts/1/conversations/4821")],
            ["title": .string("Maya Patel"), "href": .string("https://app.chatwoot.com/app/accounts/1/contacts/312")],
        ])

        plugins.applyOps(plugin: "chatwoot", ops: inbox + conversation + links, reset: true)
        plugins.setLayout(tabId: supportTab, layout: TabLayout(
            sidebar: DrawnView(id: "chatwoot.inbox", title: "Inbox", plugin: "chatwoot", root: 1),
            panels: [DrawnView(id: "chatwoot.conversation", title: "#4821 Maya Patel", plugin: "chatwoot", root: 20)],
            cards: [DrawnView(id: "chatwoot.links", title: "Chatwoot", plugin: "chatwoot", root: 30)]
        ))
    }

    private static func populateReviews(_ plugins: PluginStore) {
        let inbox = list(1, items: [
            ["title": .string("#1142 Queue webhook retries"), "selected": .bool(true),
             "badge": badge("Changes", "orange"), "onSelect": handler(1)],
            ["title": .string("#1139 Fix OAuth token refresh"),
             "badge": badge("Approved", "green"), "onSelect": handler(2)],
        ])
        let summary: [UiOp] = [
            .create(id: 20, type: "markdown"),
            .set(id: 20, key: "text", value: .string(pullRequestBody)),
        ]
        let diff = node(30, "diff", ["patch": .string(webhookPatch)])
        let guide = node(40, "diff", ["sections": .array([.object([
            "label": .string("Step 1"),
            "title": .string("Retry queue backoff"),
            "note": .string("Caps exponential retry delay at 5 minutes."),
            "patch": .string(webhookPatch),
        ])])])
        let status = list(50, items: [
            ["title": .string("Open on GitHub"), "href": .string("https://github.com/chatwoot/chatwoot/pull/1142")],
            ["title": .string("CI"), "badge": badge("2 failed", "red")],
        ])

        plugins.applyOps(plugin: "reviews", ops: inbox + summary + diff + guide + status, reset: true)
        plugins.setLayout(tabId: reviewsTab, layout: TabLayout(
            sidebar: DrawnView(id: "reviews.inbox", title: "Reviews", plugin: "reviews", root: 1),
            panels: [
                DrawnView(id: "reviews.pr:1142", title: "#1142", plugin: "reviews", root: 20),
                DrawnView(id: "reviews.diff:1142", title: "#1142 diff", plugin: "reviews", root: 30),
                DrawnView(id: "reviews.guide:1142", title: "#1142 guide", plugin: "reviews", root: 40),
            ],
            cards: [DrawnView(id: "reviews.status", title: "Pull request", plugin: "reviews", root: 50)]
        ))
    }

    private static func node(_ id: Int, _ type: String, _ props: [String: JSONValue] = [:]) -> [UiOp] {
        [.create(id: id, type: type)] + props.map { .set(id: id, key: $0.key, value: $0.value) }
    }

    /// Items take the ids that follow the list's own.
    private static func list(_ id: Int, items: [[String: JSONValue]]) -> [UiOp] {
        node(id, "list") + items.enumerated().flatMap { index, props -> [UiOp] in
            let itemId = id + index + 1
            return node(itemId, "item", props) + [.insert(parent: id, id: itemId, before: nil)]
        }
    }

    private static func badge(_ text: String, _ tint: String) -> JSONValue {
        .object(["text": .string(text), "tint": .string(tint)])
    }

    private static func handler(_ id: Int) -> JSONValue {
        .object(["handler": .number(Double(id))])
    }

    private static func message(
        _ id: String, author: String? = nil, text: String, at date: Date, _ extra: [String: JSONValue] = [:]
    ) -> JSONValue {
        var fields = extra
        fields["id"] = .string(id)
        fields["text"] = .string(text)
        fields["at"] = .number((date.timeIntervalSince1970 * 1000).rounded())
        if let author { fields["author"] = .string(author) }
        return .object(fields)
    }

    private static let pullRequestBody = """
    ## Queue webhook retries

    Failed webhooks now retry with exponential backoff.

    - Caps the delay at **5 minutes**
    - Retries only on `Net::OpenTimeout`
    """

    private static let webhookPatch = """
    diff --git a/app/jobs/webhook_job.rb b/app/jobs/webhook_job.rb
    --- a/app/jobs/webhook_job.rb
    +++ b/app/jobs/webhook_job.rb
    @@ -1,4 +1,5 @@
     class WebhookJob < ApplicationJob
    +  MAX_RETRY_DELAY = 5.minutes
       queue_as :low
    -  retry_on Net::OpenTimeout, wait: 30.seconds
    +  retry_on Net::OpenTimeout, wait: ->(n) { [(2**n).seconds, MAX_RETRY_DELAY].min }
       def perform(url, payload)
    """
}
