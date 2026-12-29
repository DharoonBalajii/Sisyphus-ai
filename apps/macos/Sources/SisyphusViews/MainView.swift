import SisyphusCore
import SwiftUI

public struct MainView: View {
    @Bindable var store: RunStore
    /// Nil shows the form for a new run.
    @ViewState private var selection: Run.ID?
    @ViewState private var task = RunTask()

    public init(store: RunStore, selection: Run.ID? = nil) {
        self.store = store
        _selection = ViewState(initialValue: selection)
    }

    public var body: some View {
        NavigationSplitView {
            List(selection: $selection) {
                Label("New run", systemImage: "square.and.pencil").tag(Run.ID?.none)
                if !store.runs.isEmpty {
                    Section("Runs") {
                        ForEach(store.runs) { run in
                            RunRow(run: run)
                                .tag(Run.ID?.some(run.id))
                                .contextMenu {
                                    Button("Remove from List", role: .destructive) { remove(run.id) }.disabled(run.isBusy)
                                }
                        }
                    }
                }
            }
            .navigationSplitViewColumnWidth(min: 200, ideal: 240, max: 340)
        } detail: {
            if let selection, let run = store.run(selection) {
                RunView(
                    run: run,
                    canContinue: !store.isBusy,
                    onStop: { store.stop() },
                    onContinue: { if let next = store.resume(run.id) { self.selection = next } },
                    onAnswer: { store.answer(with: $0) }
                )
            } else {
                NewRunView(store: store, task: $task) { selection = $0 }
            }
        }
        .frame(minWidth: 820, minHeight: 560)
        .task { if store.agents == nil { await store.findAgents() } }
    }

    private func remove(_ id: Run.ID) {
        if selection == id { selection = nil }
        store.remove(id)
    }
}

struct RunRow: View {
    let run: Run

    var body: some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(run.request).lineLimit(2)
                Text("\(run.project.lastPathComponent) · \(run.startedAt.formatted(.relative(presentation: .named)))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        } icon: {
            Image(systemName: run.state.symbol).foregroundStyle(run.state.color)
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(run.state.title)
    }
}

/// How a run is shown: its words, its symbol and its color.
struct RunState {
    let title: String
    let symbol: String
    let color: Color
}

extension Run {
    var state: RunState {
        switch (phase, result?.verdict) {
        case (.running, _) where pendingPlan != nil:
            RunState(title: "Waiting for your answer", symbol: "questionmark.circle.fill", color: .orange)
        case (.running, _):
            RunState(title: operation?.requirements.isEmpty == false ? "Working" : "Planning", symbol: "circle.dotted", color: .accentColor)
        case (.stopping, _): RunState(title: "Stopping", symbol: "stop.circle", color: .secondary)
        case (.finished, .passed): RunState(title: "Passed", symbol: "checkmark.circle.fill", color: .green)
        case (.finished, .notTested): RunState(title: "Reviewed, not tested", symbol: "checkmark.circle", color: .orange)
        case (.finished, .needsAttention): RunState(title: "Needs attention", symbol: "exclamationmark.triangle.fill", color: .orange)
        case (.finished, .stopped): RunState(title: "Stopped", symbol: "stop.circle.fill", color: .secondary)
        case (.finished, nil): RunState(title: "Could not run", symbol: "xmark.octagon.fill", color: .red)
        }
    }
}

extension SisyphusCore.Operation.Requirement.Status {
    var state: RunState {
        switch self {
        case .planned: RunState(title: "Waiting", symbol: "circle", color: .secondary)
        case .inProgress: RunState(title: "Working", symbol: "circle.dotted", color: .accentColor)
        case .passed: RunState(title: "Done", symbol: "checkmark.circle.fill", color: .green)
        case .failed: RunState(title: "Failed", symbol: "xmark.circle.fill", color: .red)
        case .blocked: RunState(title: "Blocked", symbol: "exclamationmark.circle.fill", color: .orange)
        }
    }
}
