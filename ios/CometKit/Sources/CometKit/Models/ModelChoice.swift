import Foundation

// The agent, model, effort and mode a thread runs on. The rules follow the Mac app's `model_picker::pick_model`,
// `tabs::on_agent` and `models::permission_for`, so both apps leave a tab in the same state.
public struct ModelChoice: Sendable, Equatable {
    public var agent: AgentId
    public var model: String
    public var effort: String?
    public var fast: Bool?
    public var permissionMode: PermissionMode

    public static let defaultModel = "default"

    public init(agent: AgentId, model: String, effort: String? = nil, fast: Bool? = nil, permissionMode: PermissionMode) {
        self.agent = agent
        self.model = model
        self.effort = effort
        self.fast = fast
        self.permissionMode = permissionMode
    }

    public static func modes(for option: ModelOption?) -> [PermissionMode] {
        PermissionMode.allCases.filter { mode in
            option.map { $0.permissionModes.contains(mode) } ?? (mode != .auto && mode != .plan)
        }
    }

    public static func mode(_ mode: PermissionMode, for option: ModelOption?) -> PermissionMode {
        modes(for: option).contains(mode) ? mode : .default
    }

    // The effort the chip and the sheet show: the one picked, else the model's own default.
    public func shownEffort(of option: ModelOption?) -> String? {
        effort ?? option?.defaultEffort
    }

    // As the Mac app's `models::runs_fast`.
    public func isFast(of option: ModelOption?) -> Bool {
        guard let option else { return fast == true }
        return option.fast && (fast ?? option.defaultFast ?? false)
    }

    // A thread that starts on an agent takes that agent's defaults, as the Mac app's `tabs::on_agent`.
    public static func starting(on agent: AgentId, info: AgentInfo?, defaults: AgentDefaults?) -> ModelChoice {
        let model = defaults?.model ?? defaultModel
        let landing = info?.model(model)
        return ModelChoice(
            agent: agent,
            model: model,
            effort: defaults?.effort.flatMap { effort in landing.map { $0.efforts.contains(effort) } ?? true ? effort : nil },
            permissionMode: mode(defaults?.permissionMode ?? .default, for: landing)
        )
    }

    // A model of another agent hands the thread over: the tab starts from that agent's defaults, then takes the model.
    public func picking(_ value: String, on agent: AgentInfo, defaults: AgentDefaults?) -> ModelChoice? {
        guard let option = agent.model(value) else { return nil }
        var next = agent.id == self.agent ? self : Self.starting(on: agent.id, info: agent, defaults: defaults)
        next.effort = next.effort.flatMap { option.efforts.contains($0) ? $0 : nil }
        next.fast = next.fast.flatMap { option.fast ? $0 : nil }
        next.permissionMode = Self.mode(next.permissionMode, for: option)
        next.model = option.value
        return next
    }
}
