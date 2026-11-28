import AppKit
import Observation
import SwiftUI
import WebKit

@MainActor
@Observable
final class WebViewController {
    let source: WebSource
    var loadError: String?
    weak var webView: WKWebView?

    init(source: WebSource) {
        self.source = source
    }

    func loadInitial() {
        loadError = nil
        webView?.load(URLRequest(url: source.initialURL))
    }

    func reload() {
        loadError = nil
        if webView?.url == nil {
            loadInitial()
        } else {
            webView?.reload()
        }
    }
}

struct MainContentView: View {
    let controller: WebViewController

    var body: some View {
        ZStack {
            WebViewContainer(controller: controller)
                .ignoresSafeArea(.all, edges: .bottom)

            if let loadError = controller.loadError {
                VStack(spacing: 12) {
                    Text("Unable to Load Cantos UI").font(.headline)
                    Text(loadError)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 420)
                    Button("Retry") { controller.loadInitial() }
                        .buttonStyle(.borderedProminent)
                }
                .padding(24)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
            }
        }
    }
}

struct WebViewContainer: NSViewRepresentable {
    let controller: WebViewController

    func makeCoordinator() -> Coordinator { Coordinator(controller: controller) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(
            context.coordinator.bridge,
            contentWorld: .page,
            name: WebViewBridge.handlerName
        )
        if case .bundled(let distRoot) = controller.source {
            config.setURLSchemeHandler(AssetSchemeHandler(distRoot: distRoot), forURLScheme: WebSource.appScheme)
        }

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        #if DEBUG
            webView.isInspectable = true
        #endif

        controller.webView = webView
        controller.loadInitial()
        return webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let controller: WebViewController
        let bridge = WebViewBridge()

        init(controller: WebViewController) {
            self.controller = controller
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            controller.loadError = nil
        }

        func webView(
            _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error
        ) {
            controller.loadError = error.localizedDescription
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
            controller.loadError = error.localizedDescription
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy
        {
            guard let url = action.request.url, !isInternal(url), action.navigationType == .linkActivated else {
                return .allow
            }
            NSWorkspace.shared.open(url)
            return .cancel
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for action: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = action.request.url { NSWorkspace.shared.open(url) }
            return nil
        }

        private func isInternal(_ url: URL) -> Bool {
            switch controller.source {
            case .bundled: url.scheme?.lowercased() == WebSource.appScheme
            case .devServer(let dev): url.scheme == dev.scheme && url.host == dev.host && url.port == dev.port
            }
        }
    }
}
