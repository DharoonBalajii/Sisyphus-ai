import Foundation

/// One coding agent, as `sisyphus connections --json` describes it.
public struct CodingAgent: Codable, Hashable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let installed: Bool
    public let version: String?
    public let homepage: String?

    public init(id: String, label: String, installed: Bool, version: String?, homepage: String?) {
        self.id = id
        self.label = label
        self.installed = installed
        self.version = version
        self.homepage = homepage
    }
}

struct AgentList: Decodable {
    let agents: [CodingAgent]
}

public enum Verdict: String, Codable, Sendable {
    case passed
    case notTested = "not-tested"
    case needsAttention = "needs-attention"
    case stopped
}

/// The parts of an operation that the app shows. The command sends more.
public struct Operation: Codable, Equatable, Sendable {
    public struct Requirement: Codable, Equatable, Identifiable, Sendable {
        public enum Status: String, Codable, Sendable {
            case planned
            case inProgress = "in-progress"
            case passed, failed, blocked
        }

        public let id: String
        public let title: String
        public let status: Status
        public let ownerAgentId: String?
    }

    public struct Agent: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public let role: String
        public let model: String
        public let activityDetail: String
    }

    public struct Evidence: Codable, Equatable, Sendable {
        public let check: String
        public let outcome: String
        public let detail: String
    }

    /// The run can be continued under this id. Nil in a run that an older version of the app has saved.
    public let id: String?
    public let requirements: [Requirement]
    public let agents: [Agent]
    public let evidence: [Evidence]

    init(id: String? = nil, requirements: [Requirement], agents: [Agent], evidence: [Evidence]) {
        self.id = id
        self.requirements = requirements
        self.agents = agents
        self.evidence = evidence
    }
}

/// Who will do what. It can be changed before the work starts.
public struct Plan: Codable, Equatable, Sendable {
    public struct Requirement: Codable, Equatable, Identifiable, Sendable {
        public enum Difficulty: String, Codable, CaseIterable, Sendable {
            case easy, normal, hard
        }

        public let id: String
        public var title: String
        public var acceptanceCriteria: [String]
        public var specialistRole: String
        public var dependsOn: [String]?
        public var difficulty: Difficulty?

        public init(id: String, title: String, acceptanceCriteria: [String], specialistRole: String, dependsOn: [String]? = nil, difficulty: Difficulty? = nil) {
            self.id = id
            self.title = title
            self.acceptanceCriteria = acceptanceCriteria
            self.specialistRole = specialistRole
            self.dependsOn = dependsOn
            self.difficulty = difficulty
        }
    }

    public let specification: String
    public private(set) var requirements: [Requirement]

    public init(specification: String, requirements: [Requirement]) {
        self.specification = specification
        self.requirements = requirements
    }

    /// An empty field would be refused, and the answer to that is the plan from before the changes.
    public var isComplete: Bool {
        !requirements.isEmpty && requirements.allSatisfy {
            !$0.title.allSatisfy(\.isWhitespace) && !$0.acceptanceCriteria.isEmpty && !$0.specialistRole.allSatisfy(\.isWhitespace)
        }
    }

    public mutating func update(_ requirement: Requirement) {
        guard let index = requirements.firstIndex(where: { $0.id == requirement.id }) else { return }
        requirements[index] = requirement
    }

    /// Whatever waited for the removed package does not wait any more.
    public mutating func remove(_ id: Requirement.ID) {
        requirements.removeAll { $0.id == id }
        for index in requirements.indices { requirements[index].dependsOn?.removeAll { $0 == id } }
    }
}

/// A plan that waits for an answer.
public struct PendingPlan: Codable, Equatable, Sendable {
    public let plan: Plan
    /// Why the last answer could not be used.
    public let problem: String?

    public init(plan: Plan, problem: String?) {
        self.plan = plan
        self.problem = problem
    }
}

/// The line that answers a plan. The schema is `LocalRunAnswerSchema` in `packages/ui`.
struct PlanAnswer: Encodable {
    let type: String
    let plan: Plan?

    static func start(_ plan: Plan) -> PlanAnswer { PlanAnswer(type: "start", plan: plan) }
    static let decline = PlanAnswer(type: "decline", plan: nil)
}

/// One line of `sisyphus run --events`. The schema is `LocalRunMessageSchema` in `packages/ui`.
public enum RunMessage: Equatable, Sendable {
    case started(agents: [String], checks: [String])
    case plan(PendingPlan)
    case progress(LogEntry, Operation)
    case finished(RunResult, Operation)
    case failed(String)
}

public struct LogEntry: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let occurredAt: Date
    public let summary: String
}

public struct RunResult: Codable, Equatable, Sendable {
    public let verdict: Verdict
    public let seconds: Double
    public let tokens: Int
    /// Nil when an agent did not report what it cost.
    public let dollars: Double?
    public let branch: String?
    public let leftOut: [String]
    /// Nil in a run that an older version of the app has saved.
    public let resumable: Bool?
    public let pullRequest: String?
    /// Why a result that passed did not get to GitHub.
    public let publishingProblem: String?

    init(
        verdict: Verdict, seconds: Double, tokens: Int, dollars: Double? = nil, branch: String?, leftOut: [String],
        resumable: Bool = false, pullRequest: String? = nil, publishingProblem: String? = nil
    ) {
        self.verdict = verdict
        self.seconds = seconds
        self.tokens = tokens
        self.dollars = dollars
        self.branch = branch
        self.leftOut = leftOut
        self.resumable = resumable
        self.pullRequest = pullRequest
        self.publishingProblem = publishingProblem
    }
}

extension RunMessage: Decodable {
    private enum Key: String, CodingKey {
        case type, agents, verify, event, operation, message
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: Key.self)
        switch try values.decode(String.self, forKey: .type) {
        case "started":
            self = .started(
                agents: try values.decode([String].self, forKey: .agents),
                checks: try values.decode([String].self, forKey: .verify)
            )
        case "plan":
            self = .plan(try PendingPlan(from: decoder))
        case "progress":
            self = .progress(
                try values.decode(LogEntry.self, forKey: .event),
                try values.decode(Operation.self, forKey: .operation)
            )
        case "finished":
            self = .finished(try RunResult(from: decoder), try values.decode(Operation.self, forKey: .operation))
        case "failed":
            self = .failed(try values.decode(String.self, forKey: .message))
        case let type:
            throw DecodingError.dataCorruptedError(forKey: .type, in: values, debugDescription: "Unknown message \(type)")
        }
    }

    /// Returns nil for a line that is no message, such as a warning of a library.
    public static func read(line: Data) -> RunMessage? {
        try? decoder.decode(RunMessage.self, from: line)
    }

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        // Node writes milliseconds, which the built-in ISO 8601 strategy does not accept everywhere.
        decoder.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            let withFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            if let date = (try? Date(text, strategy: withFraction)) ?? (try? Date(text, strategy: .iso8601)) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Not a date: \(text)"))
        }
        return decoder
    }()
}

/// Cuts output into lines at line feeds only. JSON can contain other characters that Swift counts as line ends.
struct LineSplitter {
    private var rest = Data()

    mutating func add(_ data: Data) -> [Data] {
        rest.append(data)
        var lines: [Data] = []
        while let end = rest.firstIndex(of: 0x0A) {
            lines.append(Data(rest[rest.startIndex..<end]))
            rest = Data(rest[rest.index(after: end)...])
        }
        return lines.filter { !$0.isEmpty }
    }
}
