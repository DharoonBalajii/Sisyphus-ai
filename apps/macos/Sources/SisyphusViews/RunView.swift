import AppKit
import SisyphusCore
import SwiftUI

struct RunView: View {
    let run: Run
    let canContinue: Bool
    let onStop: () -> Void
    let onContinue: () -> Void
    let onAnswer: (Plan?) -> Void
    @ViewState private var copied = false

    var body: some View {
        Form {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Label(run.state.title, systemImage: run.state.symbol)
                            .foregroundStyle(run.state.color)
                            .font(.headline)
                        Spacer()
                        elapsed.foregroundStyle(.secondary).monospacedDigit()
                    }
                    Text(run.request).textSelection(.enabled).lineLimit(8)
                    Text(([run.project.path(percentEncoded: false)] + run.agents).joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if let checks = run.checks {
                    LabeledContent("Tested with", value: checks.isEmpty ? "No command" : checks.joined(separator: ", "))
                }
                if let problem = run.result?.publishingProblem {
                    Text("The branch did not get to GitHub. \(problem)").foregroundStyle(.red).textSelection(.enabled)
                }
                if let problem = run.problem {
                    Text(problem).foregroundStyle(.red).textSelection(.enabled)
                }
                ForEach(Array(run.problems.enumerated()), id: \.offset) { _, problem in
                    LabeledContent(problem.check) { Text(problem.detail).textSelection(.enabled) }
                }
            }
            if let pending = run.pendingPlan {
                PlanSections(pending: pending, onAnswer: onAnswer).id(pending.problem)
            }
            if let result = run.result, let branch = result.branch {
                Section("Result") {
                    LabeledContent("Branch") { Text(branch).textSelection(.enabled) }
                    if !result.leftOut.isEmpty { LabeledContent("Left out", value: result.leftOut.joined(separator: ", ")) }
                    if result.tokens > 0 { LabeledContent("Tokens reported", value: result.tokens.formatted()) }
                    if let dollars = result.dollars, dollars > 0 { LabeledContent("Cost", value: dollars.formatted(.currency(code: "USD"))) }
                    if let page = result.pullRequest.flatMap(URL.init(string:)), page.scheme == "https" {
                        LabeledContent("Pull request") { Link(page.absoluteString, destination: page) }
                    }
                    if let command = run.reviewCommand {
                        Button(copied ? "Copied" : "Copy the Command That Shows It") {
                            NSPasteboard.general.clearContents()
                            copied = NSPasteboard.general.setString(command, forType: .string)
                        }
                    }
                }
            }
            if let operation = run.operation, !operation.requirements.isEmpty {
                Section("Packages") {
                    ForEach(operation.requirements) { requirement in
                        PackageRow(requirement: requirement, agent: operation.agents.first { $0.id == requirement.ownerAgentId })
                    }
                }
            }
            if !run.log.isEmpty {
                Section("What happened") {
                    ForEach(run.log.reversed()) { entry in
                        LabeledContent {
                            Text(entry.occurredAt, format: .dateTime.hour().minute().second()).monospacedDigit()
                        } label: {
                            Text(entry.summary).textSelection(.enabled)
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle(run.project.lastPathComponent)
        .onChange(of: run.id) { copied = false }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if run.isBusy {
                    Button("Stop", systemImage: "stop.fill", action: onStop)
                        .labelStyle(.titleAndIcon)
                        .disabled(run.phase == .stopping)
                } else {
                    if run.canContinue {
                        Button("Continue", systemImage: "play.fill", action: onContinue)
                            .labelStyle(.titleAndIcon)
                            .disabled(!canContinue)
                            .help("Continue from the finished work")
                    }
                    Button("Show Project", systemImage: "folder") { NSWorkspace.shared.activateFileViewerSelecting([run.project]) }
                }
            }
        }
    }

    @ViewBuilder private var elapsed: some View {
        if let seconds = run.result?.seconds {
            Text(Self.text(seconds))
        } else if run.isBusy {
            TimelineView(.periodic(from: run.startedAt, by: 1)) { context in
                Text(Self.text(context.date.timeIntervalSince(run.startedAt)))
            }
        }
    }

    static func text(_ seconds: Double) -> String {
        Duration.seconds(max(0, seconds.rounded())).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated))
    }
}

struct PackageRow: View {
    let requirement: SisyphusCore.Operation.Requirement
    let agent: SisyphusCore.Operation.Agent?

    var body: some View {
        LabeledContent {
            Text(requirement.status.state.title)
        } label: {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text(requirement.title)
                    if let agent {
                        Text("\(agent.role) · \(agent.model) · \(agent.activityDetail)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            } icon: {
                Image(systemName: requirement.status.state.symbol).foregroundStyle(requirement.status.state.color)
            }
        }
    }
}
