import Foundation

/// What the form keeps from one run to the next.
public struct RunSettings: Codable, Equatable, Sendable {
    /// Ids of the agents to use. Nil means every one that is installed.
    public var agents: [String]?
    public var checks = ""
    public var setup = ""
    public var parallelAgents = 4
    public var tokenLimit: Int?
    public var skills = true

    public init() {}

    static func commands(_ text: String) -> [String] {
        text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    func arguments(project: URL, request: String, agents: [String]) -> [String] {
        // "--name=value" keeps a value that starts with a dash from being read as an option.
        ["run", "--events", "--stop-with-input", "--repo=\(project.path(percentEncoded: false))", "--agent=\(agents.joined(separator: ","))"]
            + Self.commands(setup).map { "--setup=\($0)" }
            + Self.commands(checks).map { "--verify=\($0)" }
            + ["--max-parallel=\(parallelAgents)"]
            + (tokenLimit.map { ["--max-tokens=\($0)"] } ?? [])
            + (skills ? [] : ["--no-skills"])
            + ["--", request]
    }
}

public struct Run: Codable, Equatable, Identifiable, Sendable {
    public enum Phase: String, Codable, Sendable {
        case running, stopping, finished
    }

    static let longestLog = 400

    public let id: UUID
    public let request: String
    public let project: URL
    public let startedAt: Date
    public internal(set) var phase: Phase = .running
    public internal(set) var agents: [String] = []
    public internal(set) var operation: Operation?
    public internal(set) var log: [LogEntry] = []
    public internal(set) var result: RunResult?
    /// Why there is no result.
    public internal(set) var problem: String?

    public init(id: UUID = UUID(), request: String, project: URL, startedAt: Date = .now) {
        self.id = id
        self.request = request
        self.project = project
        self.startedAt = startedAt
    }

    public var isBusy: Bool { phase != .finished }

    /// The last checks that did not pass, when the run needs attention.
    public var problems: [Operation.Evidence] {
        guard result?.verdict == .needsAttention || result?.verdict == .stopped else { return [] }
        return Array((operation?.evidence ?? []).filter { $0.outcome != "passed" }.suffix(3))
    }

    /// Shows the difference in a terminal.
    public var reviewCommand: String? {
        guard let branch = result?.branch else { return nil }
        let folder = project.path(percentEncoded: false).replacingOccurrences(of: "'", with: #"'\''"#)
        return "git -C '\(folder)' diff ...\(branch)"
    }

    public mutating func apply(_ message: RunMessage) {
        switch message {
        case .started(let agents):
            self.agents = agents
        case .progress(let entry, let operation):
            self.operation = operation
            log = (log + [entry]).suffix(Self.longestLog)
        case .finished(let result, let operation):
            self.operation = operation
            self.result = result
        case .failed(let message):
            problem = message
        }
    }
}
