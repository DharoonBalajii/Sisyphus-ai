import SisyphusCore
import SwiftUI

/// Shows who will do what before any agent changes a file. Everything in it can be corrected.
struct PlanSections: View {
    let problem: String?
    let onAnswer: (Plan?) -> Void
    @ViewState private var plan: Plan

    init(pending: PendingPlan, onAnswer: @escaping (Plan?) -> Void) {
        problem = pending.problem
        self.onAnswer = onAnswer
        _plan = ViewState(initialValue: pending.plan)
    }

    var body: some View {
        Section("Is this the right plan?") {
            Text(plan.specification).textSelection(.enabled)
            if let problem { Text("This plan cannot be used: \(problem)").foregroundStyle(.red) }
            HStack {
                Button("Start with This Plan") { onAnswer(plan) }
                    .buttonStyle(.borderedProminent)
                    .disabled(!plan.isComplete)
                Button("Do Not Start", role: .cancel) { onAnswer(nil) }
            }
        }
        ForEach(plan.requirements) { requirement in
            Section(requirement.id) {
                RequirementFields(requirement: Binding(get: { requirement }, set: { plan.update($0) }))
                LabeledContent(starts(requirement)) {
                    Button("Remove", role: .destructive) { plan.remove(requirement.id) }.disabled(plan.requirements.count == 1)
                }
            }
        }
    }

    private func starts(_ requirement: Plan.Requirement) -> String {
        let earlier = requirement.dependsOn ?? []
        return earlier.isEmpty ? "Starts right away" : "Starts after \(earlier.joined(separator: ", "))"
    }
}

private struct RequirementFields: View {
    @Binding var requirement: Plan.Requirement
    /// Keeps an empty line while somebody is still typing.
    @ViewState private var criteria: String

    init(requirement: Binding<Plan.Requirement>) {
        _requirement = requirement
        _criteria = ViewState(initialValue: requirement.wrappedValue.acceptanceCriteria.joined(separator: "\n"))
    }

    var body: some View {
        TextField("Title", text: $requirement.title, axis: .vertical)
        TextField("Done when", text: $criteria, axis: .vertical)
            .onChange(of: criteria) {
                requirement.acceptanceCriteria = criteria.split(whereSeparator: \.isNewline)
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty }
            }
        TextField("Role", text: $requirement.specialistRole)
        Picker("Difficulty", selection: Binding(get: { requirement.difficulty ?? .normal }, set: { requirement.difficulty = $0 })) {
            ForEach(Plan.Requirement.Difficulty.allCases, id: \.self) { Text($0.rawValue.capitalized).tag($0) }
        }
    }
}
