import AppKit
import SisyphusCore
import SisyphusViews
import SwiftUI

@main
struct SisyphusApp: App {
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        Window("Sisyphus", id: "main") {
            MainView(store: delegate.store)
                .onChange(of: delegate.store.isBusy) { _, busy in
                    // Bounces the Dock icon once when a run ends while another app is in front.
                    if !busy { NSApp.requestUserAttention(.informationalRequest) }
                }
        }
        .defaultSize(width: 1_040, height: 760)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let store = RunStore(
        folder: Bundle.main.resourceURL?.appending(path: "orchestrator") ?? URL(filePath: "orchestrator"),
        file: URL.applicationSupportDirectory.appending(path: "Sisyphus for Mac/runs.json")
    )

    /// Closing the window must not end a run. A click on the Dock icon brings the window back.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        !store.isBusy
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard store.isBusy else {
            store.save()
            return .terminateNow
        }
        let alert = NSAlert()
        alert.messageText = "Sisyphus is still working on your request."
        alert.informativeText = "If you quit now, the agents stop and their unfinished work is lost."
        alert.addButton(withTitle: "Keep Working")
        alert.addButton(withTitle: "Stop the Run and Quit")
        guard alert.runModal() == .alertSecondButtonReturn else { return .terminateCancel }
        store.stop()
        Task {
            await store.ended()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}
