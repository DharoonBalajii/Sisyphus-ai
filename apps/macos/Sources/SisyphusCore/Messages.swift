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

    public let requirements: [Requirement]
    public let agents: [Agent]
    public let evidence: [Evidence]
}

/// One line of `sisyphus run --events`. The schema is `LocalRunMessageSchema` in `packages/ui`.
public enum RunMessage: Equatable, Sendable {
    case started(agents: [String])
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
    public let branch: String?
    public let leftOut: [String]
}

extension RunMessage: Decodable {
    private enum Key: String, CodingKey {
        case type, agents, event, operation, message
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: Key.self)
        switch try values.decode(String.self, forKey: .type) {
        case "started":
            self = .started(agents: try values.decode([String].self, forKey: .agents))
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
