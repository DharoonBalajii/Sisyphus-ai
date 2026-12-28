import Foundation

public struct AppProblem: LocalizedError, Equatable {
    public let errorDescription: String?

    public init(_ text: String) {
        errorDescription = text
    }
}

/// The `sisyphus` command that ships inside the app, and the Node.js that runs it.
public struct SisyphusCommand: Sendable {
    static let oldestNode = 22

    let node: URL
    let script: URL
    let environment: [String: String]

    /// - Parameter folder: The folder that `stage-orchestrator.mjs` writes: `cli.js` and `skills`.
    public static func find(folder: URL, environment: [String: String]) async throws -> SisyphusCommand {
        let script = folder.appending(path: "cli.js")
        guard FileManager.default.isReadableFile(atPath: script.path(percentEncoded: false)) else {
            throw AppProblem("This copy of Sisyphus is incomplete. Build or download it again.")
        }
        guard let node = executable(named: "node", path: environment["PATH"] ?? "") else {
            throw AppProblem("Sisyphus needs Node.js \(oldestNode) or newer. Install it from nodejs.org, then open Sisyphus again.")
        }
        var environment = environment
        environment["SISYPHUS_SKILL_REGISTRY_ROOT"] = folder.appending(path: "skills").path(percentEncoded: false)
        let command = SisyphusCommand(node: node, script: script, environment: environment)
        let version = try await command.collect(node: ["--version"])
        guard let major = Int(version.drop { $0 == "v" }.prefix { $0.isNumber }), major >= oldestNode else {
            throw AppProblem("Sisyphus needs Node.js \(oldestNode) or newer. This Mac has \(version.trimmingCharacters(in: .whitespacesAndNewlines)).")
        }
        return command
    }

    public func agents() async throws -> [CodingAgent] {
        let output = try await collect(node: [script.path(percentEncoded: false), "connections", "--json"])
        return try JSONDecoder().decode(AgentList.self, from: Data(output.utf8)).agents
    }

    func start(_ arguments: [String]) throws -> ChildProcess {
        try child(node: [script.path(percentEncoded: false)] + arguments)
    }

    private func collect(node arguments: [String]) async throws -> String {
        let child = try child(node: arguments)
        child.closeInput()
        var output = Data()
        var complaint = Data()
        for await part in child.output {
            switch part {
            case .standard(let data): output.append(data)
            case .error(let data): complaint.append(data)
            case .ended(code: 0): return String(decoding: output, as: UTF8.self)
            case .ended(let code):
                let reason = String(decoding: complaint, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                throw AppProblem(reason.isEmpty ? "Sisyphus stopped with code \(code)." : String(reason.suffix(500)))
            }
        }
        throw CancellationError()
    }

    private func child(node arguments: [String]) throws -> ChildProcess {
        try ChildProcess(executable: node, arguments: arguments, environment: environment, folder: .homeDirectory)
    }

    static func executable(named name: String, path: String) -> URL? {
        path.split(separator: ":")
            .map { URL(filePath: String($0), directoryHint: .isDirectory).appending(path: name) }
            .first { FileManager.default.isExecutableFile(atPath: $0.path(percentEncoded: false)) }
    }
}
