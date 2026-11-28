import Foundation
import UniformTypeIdentifiers
import WebKit

enum AssetResolutionError: Error, Equatable, Sendable {
    case invalidURL, forbiddenPath, notFound
}

struct ResolvedAsset: Equatable, Sendable {
    let fileURL: URL
    let mimeType: String
}

struct BundleAssetResolver: Sendable {
    let distRoot: URL

    init(distRoot: URL) {
        self.distRoot = distRoot.standardizedFileURL
    }

    func resolve(url: URL, fileManager: FileManager = .default) throws(AssetResolutionError) -> ResolvedAsset {
        guard url.scheme?.lowercased() == WebSource.appScheme else { throw .invalidURL }
        guard !url.path.split(separator: "/").contains("..") else { throw .forbiddenPath }

        let trimmed = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let candidate = distRoot.appendingPathComponent(trimmed.isEmpty ? "index.html" : trimmed).standardizedFileURL
        let rootPrefix = distRoot.path.hasSuffix("/") ? distRoot.path : distRoot.path + "/"
        guard candidate.path == distRoot.path || candidate.path.hasPrefix(rootPrefix) else { throw .forbiddenPath }

        var isDir: ObjCBool = false
        if fileManager.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue {
            return ResolvedAsset(fileURL: candidate, mimeType: Self.mimeType(for: candidate.pathExtension))
        }

        if candidate.pathExtension.isEmpty {
            let indexURL = distRoot.appendingPathComponent("index.html").standardizedFileURL
            if fileManager.fileExists(atPath: indexURL.path) {
                return ResolvedAsset(fileURL: indexURL, mimeType: "text/html; charset=utf-8")
            }
        }

        throw .notFound
    }

    static func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "wasm": return "application/wasm"
        default: break
        }
        guard let mime = UTType(filenameExtension: ext)?.preferredMIMEType else {
            return "application/octet-stream"
        }
        return mime.hasPrefix("text/") || mime == "application/json" ? "\(mime); charset=utf-8" : mime
    }
}

final class AssetSchemeHandler: NSObject, WKURLSchemeHandler {
    private let resolver: BundleAssetResolver

    init(distRoot: URL) {
        self.resolver = BundleAssetResolver(distRoot: distRoot)
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else {
            return respond(task, status: 400, mime: "text/plain; charset=utf-8", body: Data("Bad Request".utf8))
        }
        do {
            let asset = try resolver.resolve(url: url)
            respond(task, status: 200, mime: asset.mimeType, body: try Data(contentsOf: asset.fileURL))
        } catch let error as AssetResolutionError {
            let (status, message): (Int, String) =
                switch error {
                case .invalidURL: (400, "Invalid URL")
                case .forbiddenPath: (403, "Forbidden")
                case .notFound: (404, "Asset not found. Run `pnpm --filter @cantos/web build` first.")
                }
            respond(task, status: status, mime: "text/plain; charset=utf-8", body: Data(message.utf8))
        } catch {
            task.didFailWithError(error)
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    private func respond(_ task: any WKURLSchemeTask, status: Int, mime: String, body: Data) {
        var headers = ["Content-Type": mime, "Content-Length": String(body.count)]
        if mime.hasPrefix("text/html") { headers["Cache-Control"] = "no-cache" }
        guard
            let response = HTTPURLResponse(
                url: task.request.url ?? WebSource.appOrigin,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: headers
            )
        else {
            return task.didFailWithError(URLError(.cannotParseResponse))
        }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }
}
