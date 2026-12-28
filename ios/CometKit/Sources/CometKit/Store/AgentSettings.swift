import Foundation

public struct AgentVersion: Codable, Sendable, Equatable {
    public let installed: String?
    public let latest: String?
    public let updateAvailable: Bool
    // Comet can run the update. Else the user updates the agent the way they installed it.
    public let updatable: Bool
}

// What stands between the user and an agent that is not ready, and the one step the phone can take.
public struct AgentSetup: Sendable, Equatable {
    public enum Action: Sendable, Equatable {
        case install
        case cancel
    }

    public let hint: String
    // The agent's own words, where the hint does not hold them.
    public let problem: String?
    public let action: Action?

    init(hint: String, problem: String? = nil, action: Action?) {
        self.hint = hint
        self.problem = problem
        self.action = action
    }
}

extension AgentInfo {
    // Only the Mac can sign in, since the browser and the agent's account are there.
    public var setup: AgentSetup? {
        switch state {
        case "missing": AgentSetup(hint: problem ?? "Install it on your Mac.", action: features.contains("install") ? .install : nil)
        case "installing": AgentSetup(hint: "Downloading and installing. This takes a minute or two.", action: .cancel)
        case "signed-out": AgentSetup(hint: "Sign in on your Mac.", problem: problem, action: nil)
        case "signing-in": AgentSetup(hint: "Finish signing in on your Mac.", action: nil)
        default: nil
        }
    }

    // Words as the Mac app's `settings::version_line` puts them.
    public var versionLine: String? {
        guard let version, let installed = version.installed else { return nil }
        if version.updateAvailable {
            return "\(name) \(installed). \(version.latest ?? "A newer version") is out.\(version.updatable ? "" : " Update it the way you installed it.")"
        }
        return "\(name) \(installed)\(version.latest == nil ? "" : ", the newest")."
    }

    public var canUpdate: Bool { version?.updateAvailable == true && version?.updatable == true }

    public var isUpdating: Bool { state == "updating" }
}

extension CometStore {
    // What a new thread on an agent starts with. Nil until the core listed the agent's models. A mode the model lacks
    // shows as the one the thread would get, and stays saved for a model that has it.
    public func defaultChoice(of id: AgentId) -> ModelChoice? {
        guard let defaults = settings?.agents[id.rawValue], let agent = agent(id), !agent.models.isEmpty else { return nil }
        return .starting(on: id, info: agent, defaults: defaults)
    }

    public func setDefaultAgent(_ id: AgentId) {
        saveSettings(.threads(agent: id))
    }

    public func setDefaultFollowUp(_ followUp: FollowUp) {
        saveSettings(.threads(followUp: followUp))
    }

    public func setDefaultModel(_ model: String, of id: AgentId) {
        guard let agent = agent(id), let next = defaultChoice(of: id)?.picking(model, on: agent, defaults: nil) else { return }
        saveSettings(.agent(id, model: model, effort: PatchField(next.effort)))
    }

    public func setDefaultEffort(_ effort: String?, of id: AgentId) {
        saveSettings(.agent(id, effort: PatchField(effort)))
    }

    public func setDefaultMode(_ mode: PermissionMode, of id: AgentId) {
        saveSettings(.agent(id, permissionMode: mode))
    }

    public func installAgent(_ id: AgentId) {
        ask { try OutboundMessage.agentInstall(id) }
    }

    public func cancelAgent(_ id: AgentId) {
        ask { try OutboundMessage.agentCancel(id) }
    }

    public func updateAgent(_ id: AgentId) {
        ask { try OutboundMessage.agentUpdate(id) }
    }

    // The core answers a change with the new settings, for every client. So the phone shows what the core holds, never
    // a change it may refuse. The demo has no core, so it holds its own.
    func saveSettings(_ change: SettingsChange) {
        if demoMode {
            settings?.apply(change)
        } else {
            ask { try OutboundMessage.settingsUpdate(change) }
        }
    }
}
