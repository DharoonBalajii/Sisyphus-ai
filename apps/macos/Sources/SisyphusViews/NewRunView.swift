import SisyphusCore
import SwiftUI

struct NewRunView: View {
    @Bindable var store: RunStore
    @Binding var task: RunTask
    let onStart: (Run.ID) -> Void
    @ViewState private var choosesProject = false
    @FocusState private var writes: Bool

    var body: some View {
        Form {
            Section("Project") {
                LabeledContent {
                    Button("Choose…") { choosesProject = true }
                } label: {
                    Text(store.project?.lastPathComponent ?? "No folder chosen")
                    Text(store.project?.path(percentEncoded: false) ?? "It has to be a Git repository with at least one commit.")
                }
            }
            Section {
                Picker("Start from", selection: $task.kind) {
                    Text("A description").tag(RunTask.Kind.request)
                    Text("A GitHub issue").tag(RunTask.Kind.issue)
                    Text("A pull request to repair").tag(RunTask.Kind.pullRequest)
                }
                if task.kind != .request {
                    TextField("Number on GitHub", value: $task.number, format: .number.grouping(.never), prompt: Text(verbatim: "12"))
                }
            } footer: {
                if task.kind == .pullRequest {
                    Note("Sisyphus fixes its failed checks and open comments, tests the result and pushes it to the pull request.")
                }
            }
            Section(task.kind == .request ? "What should be built?" : "Anything to add?") {
                TextEditor(text: $task.request)
                    .font(.body)
                    .frame(minHeight: 96)
                    .focused($writes)
                    .accessibilityLabel(task.kind == .request ? "What should be built?" : "Anything to add?")
            }
            agents
            Section {
                CommandField(name: "Commands that must succeed", example: "npm test", text: $store.settings.checks)
            } header: {
                Text("Commands that must succeed")
            } footer: {
                Note("One per line. “auto” finds the project’s own. Empty uses those of the last run that passed here.")
            }
            Section {
                DisclosureGroup("More options") {
                    LabeledContent("Commands to run before the checks") {
                        CommandField(name: "Commands to run before the checks", example: "npm ci", text: $store.settings.setup)
                    }
                    TextField("Cost limit in dollars", value: $store.settings.costLimit, format: .number, prompt: Text("None"))
                    LabeledContent("Models, cheapest first") {
                        CommandField(name: "Models", example: "claude-code=haiku,sonnet", text: $store.settings.models)
                    }
                    Stepper("Agents at the same time: \(store.settings.parallelAgents)", value: $store.settings.parallelAgents, in: 1...12)
                    TextField("Token limit", value: $store.settings.tokenLimit, format: .number, prompt: Text("None"))
                    Toggle("Give the agents matching skills", isOn: $store.settings.skills)
                    Toggle("Show me the plan before the work starts", isOn: $store.settings.showPlan)
                    Toggle("Keep agents and checks away from my other files", isOn: $store.settings.isolate)
                    if task.kind != .pullRequest {
                        Toggle("Open a pull request on GitHub when it passed", isOn: $store.settings.pullRequest)
                    }
                }
            } footer: {
                Note("Agents start from your last commit; changes you have not committed are not included. They use your own accounts, so a run counts toward your limits there. The result arrives as a new branch.")
            }
        }
        .formStyle(.grouped)
        .navigationTitle("New Run")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("Start", systemImage: "play.fill", action: start)
                    .labelStyle(.titleAndIcon)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!store.canStart(task))
                    .help(store.isBusy ? "A run is in progress" : "Start the run")
            }
        }
        .fileImporter(isPresented: $choosesProject, allowedContentTypes: [.folder]) { result in
            if case .success(let folder) = result { store.choose(project: folder) }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard let folder = urls.first(where: \.hasDirectoryPath) else { return false }
            store.choose(project: folder)
            return true
        }
        .onAppear { writes = true }
    }

    @ViewBuilder private var agents: some View {
        Section {
            if store.agents == nil {
                HStack {
                    ProgressView().controlSize(.small)
                    Text("Looking for installed agents…").foregroundStyle(.secondary)
                }
            } else if let problem = store.problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
            } else if store.installedAgents.isEmpty {
                Text("No coding agent was found. Install one from the list below and sign in to it.")
            }
            ForEach(store.installedAgents) { agent in
                Toggle(isOn: Binding(
                    get: { store.selectedAgents.contains(agent.id) },
                    set: { store.setAgent(agent.id, used: $0) }
                )) {
                    Text(agent.label)
                    if let version = agent.version { Text(version) }
                }
            }
            let missing = store.agents?.filter { !$0.installed } ?? []
            if !missing.isEmpty {
                DisclosureGroup("\(missing.count) more can be installed") {
                    ForEach(missing) { agent in
                        LabeledContent(agent.label) {
                            if let page = agent.homepage.flatMap(URL.init(string:)), page.scheme == "https" {
                                Link("Website", destination: page)
                            }
                        }
                    }
                }
            }
        } header: {
            HStack {
                Text("Coding agents")
                Spacer()
                Button("Look again") { Task { await store.findAgents() } }
                    .buttonStyle(.link)
                    .disabled(store.agents == nil)
            }
        }
    }

    private func start() {
        guard let id = store.start(task) else { return }
        task = RunTask()
        onStart(id)
    }
}

/// Commands, one per line.
private struct CommandField: View {
    let name: String
    let example: String
    @Binding var text: String

    var body: some View {
        TextField(name, text: $text, prompt: Text(example), axis: .vertical)
            .labelsHidden()
            .multilineTextAlignment(.leading)
            .fontDesign(.monospaced)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct Note: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
