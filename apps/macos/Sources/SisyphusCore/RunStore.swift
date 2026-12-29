import Foundation
import Observation

/// The state of the app: the project, the form, and every run of the last weeks.
@MainActor
@Observable
public final class RunStore {
    private struct Stored: Codable {
        var project: URL?
        var settings: RunSettings
        var runs: [Run]
    }

    private static let keptRuns = 30

    public private(set) var project: URL?
    public var settings = RunSettings()
    /// The newest run comes first.
    public private(set) var runs: [Run] = []
    /// Nil until the first search is done.
    public private(set) var agents: [CodingAgent]?
    public private(set) var problem: String?

    @ObservationIgnored private let folder: URL
    @ObservationIgnored private let file: URL
    @ObservationIgnored private let environment: @Sendable () async -> [String: String]
    @ObservationIgnored private var command: SisyphusCommand?
    @ObservationIgnored private var child: ChildProcess?
    @ObservationIgnored private var following: Task<Void, Never>?

    public init(
        folder: URL,
        file: URL,
        environment: @escaping @Sendable () async -> [String: String] = { await LoginEnvironment.read() }
    ) {
        self.folder = folder
        self.file = file
        self.environment = environment
        // A first start, or a file from another version, begins without memories.
        guard let data = try? Data(contentsOf: file), let stored = try? JSONDecoder().decode(Stored.self, from: data) else { return }
        project = stored.project
        settings = stored.settings
        runs = stored.runs.map { run in
            // The app ended during this run, and that has stopped it.
            guard run.isBusy else { return run }
            var run = run
            run.phase = .finished
            run.pendingPlan = nil
            run.problem = "Sisyphus was closed during this run."
            return run
        }
    }

    public var isBusy: Bool { runs.first?.isBusy == true }
    public var installedAgents: [CodingAgent] { agents?.filter(\.installed) ?? [] }
    public var selectedAgents: [String] {
        installedAgents.map(\.id).filter { settings.agents?.contains($0) ?? true }
    }

    public func run(_ id: Run.ID) -> Run? { runs.first { $0.id == id } }

    public func findAgents() async {
        agents = nil
        problem = nil
        do {
            // The user may just have installed something, which can also change the PATH.
            let command = try await SisyphusCommand.find(folder: folder, environment: await environment())
            self.command = command
            agents = try await command.agents()
        } catch {
            agents = []
            problem = error.localizedDescription
        }
    }

    public func choose(project: URL) {
        self.project = project
        save()
    }

    public func setAgent(_ id: String, used: Bool) {
        let selected = selectedAgents
        settings.agents = installedAgents.map(\.id).filter { $0 == id ? used : selected.contains($0) }
    }

    public func canStart(_ task: RunTask) -> Bool {
        !isBusy && command != nil && project != nil && !selectedAgents.isEmpty && task.isComplete
    }

    @discardableResult
    public func start(_ task: RunTask) -> Run.ID? {
        guard canStart(task), let project else { return nil }
        return begin(Run(request: task.title, project: project), settings.arguments(project: project, task: task, agents: selectedAgents))
    }

    /// Continues a run from its plan and its finished work.
    @discardableResult
    public func resume(_ id: Run.ID) -> Run.ID? {
        guard !isBusy, let earlier = run(id), earlier.canContinue, let operation = earlier.operation?.id else { return nil }
        let folder = earlier.project.path(percentEncoded: false)
        return begin(
            Run(request: earlier.request, project: earlier.project),
            ["resume", "--events", "--stop-with-input", "--repo=\(folder)", "--", operation]
        )
    }

    /// Starts the work with a plan that may have been changed, or ends the run when there is none.
    public func answer(with plan: Plan?) {
        guard let run = runs.first, run.phase == .running, run.pendingPlan != nil else { return }
        guard var line = try? JSONEncoder().encode(plan.map(PlanAnswer.start) ?? .decline) else { return }
        line.append(0x0A)
        change(run.id) { $0.pendingPlan = nil }
        child?.send(line)
    }

    private func begin(_ run: Run, _ arguments: [String]) -> Run.ID? {
        guard let command else { return nil }
        runs = Array(([run] + runs).prefix(Self.keptRuns))
        save()
        do {
            let child = try command.start(arguments)
            self.child = child
            following = Task { await self.follow(child, run: run.id) }
        } catch {
            finish(run.id, problem: error.localizedDescription)
        }
        return run.id
    }

    /// Closing its input makes the command stop its agents and remove its temporary folder.
    public func stop() {
        guard let run = runs.first, run.phase == .running else { return }
        change(run.id) {
            $0.phase = .stopping
            $0.pendingPlan = nil
        }
        child?.closeInput()
    }

    /// Returns when no run is in progress.
    public func ended() async {
        await following?.value
    }

    public func remove(_ id: Run.ID) {
        runs.removeAll { $0.id == id && !$0.isBusy }
        save()
    }

    public func save() {
        let stored = Stored(project: project, settings: settings, runs: runs)
        guard let data = try? JSONEncoder().encode(stored) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: .atomic)
    }

    private func follow(_ child: ChildProcess, run id: Run.ID) async {
        // A laptop that falls asleep would cut the agents off from their service.
        let activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiated, .idleSystemSleepDisabled],
            reason: "Coding agents are working"
        )
        defer { ProcessInfo.processInfo.endActivity(activity) }
        var lines = LineSplitter()
        var complaint = ""
        var code: Int32 = 0
        for await part in child.output {
            switch part {
            case .standard(let data):
                let messages = lines.add(data).compactMap(RunMessage.read)
                if !messages.isEmpty { change(id) { run in messages.forEach { run.apply($0) } } }
            case .error(let data):
                complaint = String((complaint + String(decoding: data, as: UTF8.self)).suffix(2_000))
            case .ended(let ended):
                code = ended
            }
        }
        let reason = complaint.trimmingCharacters(in: .whitespacesAndNewlines)
        finish(id, problem: reason.isEmpty ? "The run ended without a result (code \(code))." : reason)
    }

    /// - Parameter problem: Shown when the command itself has reported neither a result nor a reason.
    private func finish(_ id: Run.ID, problem: String) {
        change(id) { run in
            run.phase = .finished
            run.pendingPlan = nil
            if run.result == nil && run.problem == nil { run.problem = problem }
        }
        child = nil
        save()
    }

    private func change(_ id: Run.ID, _ body: (inout Run) -> Void) {
        guard let index = runs.firstIndex(where: { $0.id == id }) else { return }
        body(&runs[index])
    }
}
