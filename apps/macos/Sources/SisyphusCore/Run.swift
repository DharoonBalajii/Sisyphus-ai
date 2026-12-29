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
    /// In dollars.
    public var costLimit: Double?
    /// Models of one agent per line, from the cheapest to the strongest, like "claude-code=haiku,sonnet".
    public var models = ""
    /// Waits for an answer to the plan before any agent changes a file.
    public var showPlan = true
    public var isolate = false
    /// Pushes a result that passed and opens a pull request for it.
    public var pullRequest = false

    public init() {}

    /// A file from an older version of the app has fewer values.
    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        agents = try values.decodeIfPresent([String].self, forKey: .agents)
        checks = try values.decodeIfPresent(String.self, forKey: .checks) ?? checks
        setup = try values.decodeIfPresent(String.self, forKey: .setup) ?? setup
        parallelAgents = try values.decodeIfPresent(Int.self, forKey: .parallelAgents) ?? parallelAgents
        tokenLimit = try values.decodeIfPresent(Int.self, forKey: .tokenLimit)
        skills = try values.decodeIfPresent(Bool.self, forKey: .skills) ?? skills
        costLimit = try values.decodeIfPresent(Double.self, forKey: .costLimit)
        models = try values.decodeIfPresent(String.self, forKey: .models) ?? models
        showPlan = try values.decodeIfPresent(Bool.self, forKey: .showPlan) ?? showPlan
        isolate = try values.decodeIfPresent(Bool.self, forKey: .isolate) ?? isolate
        pullRequest = try values.decodeIfPresent(Bool.self, forKey: .pullRequest) ?? pullRequest
    }

    static func commands(_ text: String) -> [String] {
        text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    func arguments(project: URL, task: RunTask, agents: [String]) -> [String] {
        // A repair follows from the failed checks and comments, so there is no plan to agree on.
        let repairs = task.kind == .pullRequest
        // "--name=value" keeps a value that starts with a dash from being read as an option.
        return [repairs ? "repair" : "run", "--events", "--stop-with-input", "--repo=\(project.path(percentEncoded: false))", "--agent=\(agents.joined(separator: ","))"]
            + Self.commands(setup).map { "--setup=\($0)" }
            + Self.commands(checks).map { "--verify=\($0)" }
            + ["--max-parallel=\(parallelAgents)"]
            + (tokenLimit.map { ["--max-tokens=\($0)"] } ?? [])
            + (costLimit.map { ["--max-cost=\($0)"] } ?? [])
            + Self.commands(models).map { "--model=\($0)" }
            + (isolate ? ["--isolation=system"] : [])
            + (skills ? [] : ["--no-skills"])
            + (showPlan && !repairs ? ["--approve"] : [])
            + (pullRequest && !repairs ? ["--pull-request"] : [])
            + (task.kind == .issue ? task.number.map { ["--issue=\($0)"] } ?? [] : [])
            + ["--"]
            + (repairs ? task.number.map { ["\($0)"] } ?? [] : [])
            + (task.words.isEmpty ? [] : [task.words])
    }
}

/// What a run starts from. An issue and a pull request need their number, and words may be added.
public struct RunTask: Equatable, Sendable {
    public enum Kind: Sendable {
        case request, issue, pullRequest
    }

    public var kind: Kind
    public var number: Int?
    public var request: String

    public init(_ kind: Kind = .request, number: Int? = nil, request: String = "") {
        self.kind = kind
        self.number = number
        self.request = request
    }

    var words: String { request.trimmingCharacters(in: .whitespacesAndNewlines) }

    public var isComplete: Bool {
        guard words.count <= 20_000 else { return false }
        return kind == .request ? words.count >= 3 : (number ?? 0) > 0
    }

    var title: String {
        let what: String? = switch kind {
        case .request: nil
        case .issue: "Issue #\(number ?? 0)"
        case .pullRequest: "Repair pull request #\(number ?? 0)"
        }
        return [what, words.isEmpty ? nil : words].compactMap(\.self).joined(separator: ": ")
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
    /// The commands that will test the result. Nil until they are known.
    public internal(set) var checks: [String]?
    public internal(set) var pendingPlan: PendingPlan?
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
    public var canContinue: Bool { phase == .finished && result?.resumable == true && operation?.id != nil }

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
        case .started(let agents, let checks):
            self.agents = agents
            self.checks = checks
        case .plan(let plan):
            if phase == .running { pendingPlan = plan }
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
