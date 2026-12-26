import Foundation

// Answers to an agent's questions, one question at a time. The rules follow the Mac app's `questions.rs`: an answer
// is keyed by the question's id, else its text, and several picks join with a comma.
public struct QuestionDraft: Sendable, Equatable {
    public enum Advance: Sendable, Equatable {
        case next
        case answers([String: String])
    }

    public private(set) var index = 0
    private var selected: [String: [String]] = [:]
    private var custom: [String: String] = [:]

    public init() {}

    public func customText(for question: Question) -> String {
        custom[question.key] ?? ""
    }

    public mutating func setCustomText(_ text: String, for question: Question) {
        custom[question.key] = text
    }

    public func answer(of question: Question) -> String? {
        let typed = (custom[question.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty { return typed }
        guard let picks = selected[question.key], !picks.isEmpty else { return nil }
        return picks.joined(separator: ", ")
    }

    public func isPicked(_ question: Question, _ label: String) -> Bool {
        let typed = (custom[question.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard typed.isEmpty else { return false }
        return selected[question.key]?.contains(label) == true
    }

    public mutating func pick(_ question: Question, _ label: String) {
        let hadCustom = !(custom[question.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        var current = hadCustom ? [] : (selected[question.key] ?? [])
        if !question.multiSelect {
            current = [label]
        } else if let at = current.firstIndex(of: label) {
            current.remove(at: at)
        } else {
            current.append(label)
        }
        selected[question.key] = current
        custom[question.key] = ""
    }

    public mutating func advance(_ questions: [Question]) -> Advance? {
        guard questions.indices.contains(index), answer(of: questions[index]) != nil else { return nil }
        if index + 1 < questions.count {
            index += 1
            return .next
        }
        var answers: [String: String] = [:]
        for question in questions {
            guard let answer = answer(of: question) else { return nil }
            answers[question.key] = answer
        }
        return .answers(answers)
    }

    public mutating func back() {
        index = max(index - 1, 0)
    }
}
