import Foundation
import Testing
@testable import SisyphusCore

private let operation = """
{"id":"run-1","requestSummary":"x","status":"approved","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z",\
"requirements":[{"id":"REQ-01","title":"Write it","acceptanceCriteria":["done"],"status":"in-progress","ownerAgentId":"a1"}],\
"agents":[{"id":"a1","role":"backend","model":"Codex","requirementIds":["REQ-01"],"activityDetail":"Editing"}],\
"safety":{"status":"passed","findings":0},"evidence":[{"check":"npm test","outcome":"failed","detail":"1 failed"}]}
"""
private let started = #"{"type":"started","agents":["Codex"]}"#
private let progress = """
{"type":"progress","event":{"id":"e1","taskId":"t","type":"PLANNED","occurredAt":"2026-01-01T10:20:30.456Z","summary":"One\u{2028}line","payloadDigest":"0"},"operation":\(operation)}
"""
private func finished(_ verdict: String) -> String {
    #"{"type":"finished","verdict":"\#(verdict)","seconds":12.5,"tokens":3,"branch":"sisyphus/x","leftOut":[],"operation":\#(operation)}"#
}

@Suite struct Messages {
    @Test func readsEveryKindOfLine() throws {
        #expect(RunMessage.read(line: Data(started.utf8)) == .started(agents: ["Codex"]))
        guard case .progress(let entry, let state)? = RunMessage.read(line: Data(progress.utf8)) else { Issue.record("no progress"); return }
        #expect(entry.summary == "One\u{2028}line")
        #expect(entry.occurredAt.timeIntervalSince1970.truncatingRemainder(dividingBy: 1) > 0.4)
        #expect(state.requirements.first?.status == .inProgress)
        guard case .finished(let result, _)? = RunMessage.read(line: Data(finished("needs-attention").utf8)) else { Issue.record("no result"); return }
        #expect(result.verdict == .needsAttention)
        #expect(RunMessage.read(line: Data(#"{"type":"failed","message":"No"}"#.utf8)) == .failed("No"))
        #expect(RunMessage.read(line: Data("(node) Warning".utf8)) == nil)
    }

    @Test func splitsLinesThatArriveInPieces() {
        var lines = LineSplitter()
        #expect(lines.add(Data("ab".utf8)).isEmpty)
        #expect(lines.add(Data("c\nd\u{2028}e\n\nf".utf8)).map { String(decoding: $0, as: UTF8.self) } == ["abc", "d\u{2028}e"])
        #expect(lines.add(Data("\n".utf8)).map { String(decoding: $0, as: UTF8.self) } == ["f"])
    }
}

@Suite struct Environments {
    @Test func readsVariablesBetweenTheMarksOnly() throws {
        let output = Data("Welcome!\n__sisyphus_environment__A=1\0PWD=/x\0B=two=2\nlines\0__sisyphus_environment__bye".utf8)
        #expect(LoginEnvironment.parse(output) == ["A": "1", "B": "two=2\nlines"])
        #expect(LoginEnvironment.parse(Data("__sisyphus_environment__A=1".utf8)) == nil)
    }

    @Test func asksTheShellAndKeepsTheUsualFolders() async throws {
        let environment = await LoginEnvironment.read(current: ["PATH": "/custom", "HOME": NSHomeDirectory()], shell: "/bin/sh")
        let folders = try #require(environment["PATH"]).split(separator: ":")
        #expect(folders.contains("/usr/bin"))
        #expect(folders.contains("/opt/homebrew/bin"))
    }

    @Test func aProfileThatHangsDoesNotHangTheApp() async throws {
        let folder = try temporaryFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let shell = try script("#!/bin/sh\nexec sleep 30\n", in: folder)
        let clock = ContinuousClock()
        let start = clock.now
        let environment = await LoginEnvironment.read(current: ["PATH": "/bin"], shell: shell.path(percentEncoded: false), timeout: .milliseconds(300))
        #expect(environment["PATH"]?.hasPrefix("/bin:") == true)
        #expect(clock.now - start < .seconds(5))
    }
}

@Suite struct Arguments {
    @Test func passesEveryOption() {
        var settings = RunSettings()
        settings.checks = "npm test\n\n  npm run lint  \n"
        settings.setup = "npm ci"
        settings.tokenLimit = 5_000
        settings.skills = false
        #expect(settings.arguments(project: URL(filePath: "/tmp/my project"), request: "--Add it", agents: ["codex", "opencode"]) == [
            "run", "--events", "--stop-with-input", "--repo=/tmp/my project", "--agent=codex,opencode",
            "--setup=npm ci", "--verify=npm test", "--verify=npm run lint", "--max-parallel=4", "--max-tokens=5000", "--no-skills",
            "--", "--Add it",
        ])
    }

    @Test func quotesTheProjectInTheCommandToCopy() {
        var run = Run(request: "x", project: URL(filePath: "/tmp/it's mine"))
        #expect(run.reviewCommand == nil)
        run.apply(.finished(RunResult(verdict: .passed, seconds: 1, tokens: 0, branch: "sisyphus/x", leftOut: []), Operation(requirements: [], agents: [], evidence: [])))
        #expect(run.reviewCommand == #"git -C '/tmp/it'\''s mine' diff ...sisyphus/x"#)
    }
}

/// Uses a stand-in for the command: a real child process that behaves the way `cli.js` does.
@MainActor
@Suite struct Runs {
    @Test func followsARunAndRemembersIt() async throws {
        let setup = try await Setup(run: "say(\(quoted(started))); say(\(quoted(progress))); say(\(quoted(finished("passed"))));")
        defer { setup.remove() }
        let store = setup.store
        #expect(store.installedAgents.map(\.id) == ["codex", "opencode"])
        store.setAgent("opencode", used: false)
        #expect(store.selectedAgents == ["codex"])
        #expect(!store.canStart(request: "ab"))
        let id = try #require(store.start(request: " Add a page "))
        #expect(store.isBusy)
        #expect(store.start(request: "A second one") == nil)
        await store.ended()

        let run = try #require(store.run(id))
        #expect(run.request == "Add a page")
        #expect(run.phase == .finished)
        #expect(run.agents == ["Codex"])
        #expect(run.log.count == 1)
        #expect(run.result?.branch == "sisyphus/x")
        #expect(run.problem == nil)
        let again = setup.reopened()
        #expect(again.runs == store.runs)
        #expect(again.project == store.project)
        #expect(again.settings.agents == ["codex"])
    }

    @Test func leavesNoAgentSelectedWhenTheLastOneIsTurnedOff() async throws {
        let setup = try await Setup(run: "")
        defer { setup.remove() }
        setup.store.setAgent("codex", used: false)
        setup.store.setAgent("opencode", used: false)
        #expect(setup.store.selectedAgents.isEmpty)
        #expect(!setup.store.canStart(request: "Add a page"))
    }

    @Test func stopsARunByClosingItsInput() async throws {
        let setup = try await Setup(run: "say(\(quoted(started))); process.stdin.on('end', () => { say(\(quoted(finished("stopped")))); process.exit(1); }).resume();")
        defer { setup.remove() }
        let id = try #require(setup.store.start(request: "Wait for me"))
        while setup.store.run(id)?.agents.isEmpty == true { try await Task.sleep(for: .milliseconds(20)) }
        setup.store.stop()
        #expect(setup.store.run(id)?.phase == .stopping)
        await setup.store.ended()
        #expect(setup.store.run(id)?.result?.verdict == .stopped)
    }

    @Test func saysWhyARunHasNoResult() async throws {
        let setup = try await Setup(run: "process.stderr.write('sisyphus: it broke'); process.exitCode = 3;")
        defer { setup.remove() }
        let id = try #require(setup.store.start(request: "Add a page"))
        await setup.store.ended()
        #expect(setup.store.run(id)?.problem == "sisyphus: it broke")
        #expect(setup.store.run(id)?.result == nil)
    }

    @Test func explainsThatNodeIsMissing() async throws {
        let setup = try await Setup(run: "")
        defer { setup.remove() }
        await #expect(throws: AppProblem("Sisyphus needs Node.js 22 or newer. Install it from nodejs.org, then open Sisyphus again.")) {
            try await SisyphusCommand.find(folder: setup.folder, environment: ["PATH": "/nowhere"])
        }
        let old = try script("#!/bin/sh\necho v18.2.0\n", in: setup.folder, name: "node")
        await #expect(throws: AppProblem("Sisyphus needs Node.js 22 or newer. This Mac has v18.2.0.")) {
            try await SisyphusCommand.find(folder: setup.folder, environment: ["PATH": old.deletingLastPathComponent().path(percentEncoded: false)])
        }
    }
}

@MainActor
private struct Setup {
    let folder: URL
    let store: RunStore
    private let environment: [String: String]

    init(run: String) async throws {
        folder = try temporaryFolder()
        let agents = ["codex", "opencode", "qwen"].map { #"{"id":"\#($0)","label":"\#($0)","installed":\#($0 != "qwen"),"version":null,"homepage":null}"# }
        try """
        const say = (line) => process.stdout.write(line + "\\n");
        if (process.argv[2] === "connections") say('{"agents":[\(agents.joined(separator: ","))]}');
        else { \(run) }
        """.write(to: folder.appending(path: "cli.js"), atomically: true, encoding: .utf8)
        environment = await LoginEnvironment.read()
        store = Self.makeStore(folder, environment)
        await store.findAgents()
        try #require(store.problem == nil)
        store.choose(project: folder)
    }

    func reopened() -> RunStore { Self.makeStore(folder, environment) }
    func remove() { try? FileManager.default.removeItem(at: folder) }

    private static func makeStore(_ folder: URL, _ environment: [String: String]) -> RunStore {
        RunStore(folder: folder, file: folder.appending(path: "state/runs.json"), environment: { environment })
    }
}

private func temporaryFolder() throws -> URL {
    let folder = URL.temporaryDirectory.appending(path: "sisyphus-mac-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
}

private func script(_ text: String, in folder: URL, name: String = "shell") throws -> URL {
    let file = folder.appending(path: name)
    try text.write(to: file, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path(percentEncoded: false))
    return file
}

private func quoted(_ text: String) -> String {
    String(decoding: (try? JSONEncoder().encode(text)) ?? Data(), as: UTF8.self)
}
