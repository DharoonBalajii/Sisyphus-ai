import Foundation

/// A started program whose output arrives as a stream. Closing its input asks it to stop.
final class ChildProcess: Sendable {
    enum Output: Sendable {
        case standard(Data)
        case error(Data)
        case ended(code: Int32)
    }

    let output: AsyncStream<Output>
    private let input: Pipe
    private let process: Process

    init(executable: URL, arguments: [String], environment: [String: String], folder: URL) throws {
        let process = Process()
        let input = Pipe()
        let standardOutput = Pipe()
        let standardError = Pipe()
        process.executableURL = executable
        process.arguments = arguments
        process.environment = environment
        process.currentDirectoryURL = folder
        process.standardInput = input
        process.standardOutput = standardOutput
        process.standardError = standardError

        let (stream, continuation) = AsyncStream.makeStream(of: Output.self)
        // The end counts only once both pipes are empty, or the last lines could get lost.
        let open = DispatchGroup()
        for (pipe, wrap) in [(standardOutput, Output.standard), (standardError, Output.error)] as [(Pipe, @Sendable (Data) -> Output)] {
            open.enter()
            pipe.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                if data.isEmpty {
                    handle.readabilityHandler = nil
                    open.leave()
                } else {
                    continuation.yield(wrap(data))
                }
            }
        }
        open.enter()
        process.terminationHandler = { _ in open.leave() }
        do {
            try process.run()
        } catch {
            process.terminationHandler = nil
            for pipe in [standardOutput, standardError] { pipe.fileHandleForReading.readabilityHandler = nil }
            continuation.finish()
            throw error
        }
        open.notify(queue: .global()) {
            continuation.yield(.ended(code: process.terminationStatus))
            continuation.finish()
        }
        self.output = stream
        self.input = input
        self.process = process
    }

    func send(_ data: Data) {
        // Writing to a command that has just ended would otherwise end the app as well.
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        try? input.fileHandleForWriting.write(contentsOf: data)
    }

    func closeInput() {
        try? input.fileHandleForWriting.close()
    }

    func kill() {
        if process.isRunning { Darwin.kill(process.processIdentifier, SIGKILL) }
    }
}
