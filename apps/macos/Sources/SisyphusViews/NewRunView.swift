import SisyphusCore
import SwiftUI

struct NewRunView: View {
    @Bindable var store: RunStore
    @Binding var request: String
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
            Section("What should be built?") {
                TextEditor(text: $request)
                    .font(.body)
                    .frame(minHeight: 96)
                    .focused($writes)
                    .accessibilityLabel("What should be built?")
            }
            agents
            Section {
                CommandField(name: "Commands that must succeed", example: "npm test", text: $store.settings.checks)
            } header: {
                Text("Commands that must succeed")
            } footer: {
                Note("One per line. Without any, the result is reviewed but not tested.")
            }
            Section {
                DisclosureGroup("More options") {
                    LabeledContent("Commands to run before the checks") {
                        CommandField(name: "Commands to run before the checks", example: "npm ci", text: $store.settings.setup)
                    }
                    Stepper("Agents at the same time: \(store.settings.parallelAgents)", value: $store.settings.parallelAgents, in: 1...12)
                    TextField("Token limit", value: $store.settings.tokenLimit, format: .number, prompt: Text("None"))
                    Toggle("Give the agents matching skills", isOn: $store.settings.skills)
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
                    .disabled(!store.canStart(request: request))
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
        guard let id = store.start(request: request) else { return }
        request = ""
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
