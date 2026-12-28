import Foundation

/// An app opened from Finder does not get the PATH that the terminal has, so it would find neither
/// Node.js nor the coding agents. This asks the login shell, as VS Code does.
public enum LoginEnvironment {
    private static let mark = "__sisyphus_environment__"
    private static let shellOnly: Set<String> = ["_", "OLDPWD", "PWD", "SHLVL"]

    public static func read(
        current: [String: String] = ProcessInfo.processInfo.environment,
        shell: String? = nil,
        timeout: Duration = .seconds(10)
    ) async -> [String: String] {
        let shell = shell ?? current["SHELL"] ?? "/bin/zsh"
        let found = await variables(shell: shell, current: current, timeout: timeout)
        var environment = current.merging(found) { _, new in new }
        environment["PATH"] = withUsualFolders(environment["PATH"])
        return environment
    }

    private static func variables(shell: String, current: [String: String], timeout: Duration) async -> [String: String] {
        // The marks separate the variables from whatever a profile prints.
        let script = "printf %s \(mark); /usr/bin/env -0; printf %s \(mark)"
        guard let child = try? ChildProcess(
            executable: URL(filePath: shell),
            arguments: ["-ilc", script],
            environment: current,
            folder: .homeDirectory
        ) else { return [:] }
        child.closeInput()
        let reading = Task {
            var output = Data()
            for await part in child.output {
                if case .standard(let data) = part { output.append(data) }
                // A profile can leave a program running that holds the output open, so the end may never come.
                if let found = parse(output) { return found }
            }
            return [String: String]()
        }
        let timer = Task {
            try await Task.sleep(for: timeout)
            child.kill()
            reading.cancel()
        }
        defer { timer.cancel() }
        return await reading.value
    }

    static func parse(_ output: Data) -> [String: String]? {
        let mark = Data(mark.utf8)
        guard let start = output.range(of: mark),
              let end = output.range(of: mark, in: start.upperBound..<output.endIndex) else { return nil }
        var variables: [String: String] = [:]
        for entry in output[start.upperBound..<end.lowerBound].split(separator: 0) {
            guard let equals = entry.firstIndex(of: UInt8(ascii: "=")) else { continue }
            let name = String(decoding: entry[..<equals], as: UTF8.self)
            if name.isEmpty || shellOnly.contains(name) { continue }
            variables[name] = String(decoding: entry[entry.index(after: equals)...], as: UTF8.self)
        }
        return variables
    }

    static func withUsualFolders(_ path: String?) -> String {
        let folders = (path ?? "").split(separator: ":").map(String.init)
        let usual = [
            URL.homeDirectory.appending(path: ".local/bin").path(percentEncoded: false),
            "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
        ]
        return (folders + usual.filter { !folders.contains($0) }).joined(separator: ":")
    }
}
