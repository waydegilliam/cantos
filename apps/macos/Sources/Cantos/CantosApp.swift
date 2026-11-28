import AppKit
import SwiftUI

enum WebSource: Equatable, Sendable {
    static let appScheme = "cantos"
    static let appOrigin = URL(string: "cantos://app/")!

    case devServer(URL)
    case bundled(URL)

    var initialURL: URL {
        switch self {
        case .devServer(let url): url
        case .bundled: Self.appOrigin
        }
    }

    static func resolve(
        arguments: [String] = CommandLine.arguments,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        bundleResourceURL: URL? = Bundle.main.resourceURL,
        currentDirectoryURL: URL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true),
        fileManager: FileManager = .default
    ) -> WebSource {
        if let cliURL = parseDevURL(from: arguments) {
            return .devServer(cliURL)
        }
        if let raw = environment["CANTOS_WEB_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !raw.isEmpty, let url = URL(string: raw)
        {
            return .devServer(url)
        }
        if let dist = environment["CANTOS_WEB_DIST"]?.trimmingCharacters(in: .whitespacesAndNewlines), !dist.isEmpty {
            return .bundled(URL(fileURLWithPath: dist, isDirectory: true).standardizedFileURL)
        }

        let candidates = [
            bundleResourceURL?.appendingPathComponent("WebDist", isDirectory: true),
            currentDirectoryURL.appendingPathComponent("apps/web/dist", isDirectory: true),
            currentDirectoryURL.appendingPathComponent("../web/dist", isDirectory: true).standardizedFileURL
        ].compactMap(\.self)

        let match = candidates.first { fileManager.fileExists(atPath: $0.appendingPathComponent("index.html").path) }
        return .bundled((match ?? candidates[0]).standardizedFileURL)
    }

    private static func parseDevURL(from arguments: [String]) -> URL? {
        for index in arguments.indices {
            if arguments[index] == "--dev-url", arguments.indices.contains(index + 1) {
                return URL(string: arguments[index + 1])
            }
            if arguments[index].hasPrefix("--dev-url=") {
                return URL(string: String(arguments[index].dropFirst("--dev-url=".count)))
            }
        }
        return nil
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

@main
struct CantosApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var controller = WebViewController(source: WebSource.resolve())

    var body: some Scene {
        WindowGroup("Cantos") {
            MainContentView(controller: controller)
                .frame(minWidth: 640, minHeight: 480)
        }
        .defaultSize(width: 1200, height: 800)
        .commands {
            CommandGroup(after: .toolbar) {
                Button("Reload") { controller.reload() }
                    .keyboardShortcut("r", modifiers: .command)
            }
        }
    }
}
