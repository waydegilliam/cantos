import AppKit
import Foundation
import WebKit

enum BridgeCommand: Equatable, Sendable {
    case ping(message: String?)
    case openExternal(url: URL)
    case setAttentionCount(count: Int)
}

enum BridgeError: Error, LocalizedError, Equatable, Sendable {
    case invalidEnvelope
    case unknownMethod(String)
    case invalidParams(String)

    var errorDescription: String? {
        switch self {
        case .invalidEnvelope: "Bridge message must be an object with a string 'method' field."
        case .unknownMethod(let method): "Unknown bridge method: \(method)"
        case .invalidParams(let detail): "Invalid bridge params: \(detail)"
        }
    }
}

func parseBridgeCommand(from raw: [String: Any]) throws(BridgeError) -> BridgeCommand {
    guard let method = raw["method"] as? String else { throw .invalidEnvelope }
    let params = raw["params"] as? [String: Any] ?? [:]

    switch method {
    case "ping":
        return .ping(message: params["message"] as? String)
    case "openExternal":
        guard let urlString = params["url"] as? String,
            let url = URL(string: urlString),
            let scheme = url.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            url.host?.isEmpty == false
        else { throw .invalidParams("openExternal requires a valid http or https URL.") }
        return .openExternal(url: url)
    case "setAttentionCount":
        guard let count = (params["count"] as? Int) ?? (params["count"] as? NSNumber)?.intValue else {
            throw .invalidParams("setAttentionCount requires a numeric 'count'.")
        }
        return .setAttentionCount(count: max(0, count))
    default:
        throw .unknownMethod(method)
    }
}

@MainActor
final class WebViewBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "cantosBridge"

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard let body = message.body as? [String: Any] else {
            return (nil, BridgeError.invalidEnvelope.localizedDescription)
        }
        do {
            return execute(try parseBridgeCommand(from: body))
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    private func execute(_ command: BridgeCommand) -> (Any?, String?) {
        switch command {
        case .ping(let echo):
            var payload: [String: Any] = [
                "pong": true,
                "shell": "swift-wkwebview",
                "appVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
                    ?? "0.1.0-dev",
                "osVersion": ProcessInfo.processInfo.operatingSystemVersionString,
                "timestamp": Date.now.ISO8601Format()
            ]
            if let echo { payload["echo"] = echo }
            return (payload, nil)
        case .openExternal(let url):
            return NSWorkspace.shared.open(url)
                ? (["ok": true], nil) : (nil, "Failed to open URL: \(url.absoluteString)")
        case .setAttentionCount(let count):
            NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
            return (["ok": true], nil)
        }
    }
}
