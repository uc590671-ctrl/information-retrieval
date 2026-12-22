import AppKit
import WebKit

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 1180, height: 780),
        styleMask: [.titled, .closable, .miniaturizable, .resizable],
        backing: .buffered, defer: false
    )
    private let web = WKWebView()
    private let message = NSTextField(wrappingLabelWithString: "")
    private let spinner = NSProgressIndicator()
    private lazy var retry = NSButton(title: "重新连接", target: self, action: #selector(start))
    private var server: Process?
    private var origin: URL?
    private let linkedProject = Bundle.main.object(forInfoDictionaryKey: "ProjectDirectory") as? String
    private let projectKey = "SelectedProjectDirectory"

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        window.title = "RAG 问答"
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 660, height: 500)
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(srgbRed: 0.03, green: 0.10, blue: 0.15, alpha: 1)
        window.center()
        window.setFrameAutosaveName("DocRAGWorkspace")
        let content = window.contentView!
        let logo = NSImageView(image: NSApp.applicationIconImage)
        logo.imageScaling = .scaleProportionallyUpOrDown
        message.alignment = .center
        message.textColor = .secondaryLabelColor
        message.font = .systemFont(ofSize: 15)
        spinner.style = .spinning
        spinner.controlSize = .small
        let status = NSStackView(views: [logo, message, spinner, retry])
        status.orientation = .vertical
        status.spacing = 16
        status.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(status)
        NSLayoutConstraint.activate([
            logo.widthAnchor.constraint(equalToConstant: 82),
            logo.heightAnchor.constraint(equalToConstant: 82),
            message.widthAnchor.constraint(lessThanOrEqualToConstant: 440),
            status.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            status.centerYAnchor.constraint(equalTo: content.centerYAnchor)
        ])
        web.navigationDelegate = self
        web.uiDelegate = self
        web.underPageBackgroundColor = window.backgroundColor
        web.frame = content.bounds
        web.autoresizingMask = [.width, .height]
        content.addSubview(web)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        start()
    }

    private func installMenu() {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let menu = NSMenu(title: title)
            bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
            return menu
        }
        let appMenu = submenu("RAG 问答")
        appMenu.addItem(withTitle: "关于 RAG 问答", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 RAG 问答", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 RAG 问答", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        if linkedProject == nil {
            let library = submenu("资料库")
            library.addItem(withTitle: "使用已有项目…", action: #selector(chooseProject), keyEquivalent: "o").target = self
            library.addItem(withTitle: "切回独立资料库", action: #selector(useDefaultLibrary), keyEquivalent: "").target = self
        }
        let edit = submenu("编辑")
        for (label, action, key) in [("撤销", "undo:", "z"), ("重做", "redo:", "Z"),
                                     ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
                                     ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            edit.addItem(withTitle: label, action: Selector(action), keyEquivalent: key)
        }
        let view = submenu("窗口")
        view.addItem(withTitle: "重新载入", action: #selector(refresh), keyEquivalent: "r").target = self
        view.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        view.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = view
        NSApp.mainMenu = bar
    }

    private func show(_ text: String, failed: Bool = false) {
        web.isHidden = true
        message.stringValue = text
        retry.isHidden = !failed
        spinner.isHidden = failed
        if failed { spinner.stopAnimation(nil) } else { spinner.startAnimation(nil) }
    }

    @objc private func refresh() {
        if !retry.isHidden { start() }
        else if !web.isHidden { web.reload() }
    }

    @objc private func chooseProject() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.prompt = "切换资料库"
        panel.message = "请选择你信任的 RAG 问答项目文件夹。应用将直接读写其中的知识库和模型设置。"
        guard panel.runModal() == .OK, let folder = panel.url else { return }
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("package.json")),
              let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              manifest["name"] as? String == "doc-rag" else {
            let alert = NSAlert()
            alert.messageText = "未找到 RAG 问答项目"
            alert.informativeText = "请选择包含项目 package.json 的文件夹。"
            alert.runModal()
            return
        }
        UserDefaults.standard.set(folder.path, forKey: projectKey)
        start()
    }

    @objc private func useDefaultLibrary() {
        guard UserDefaults.standard.string(forKey: projectKey) != nil else { return }
        UserDefaults.standard.removeObject(forKey: projectKey)
        start()
    }

    private func libraryDirectory() throws -> URL {
        if let path = linkedProject ?? UserDefaults.standard.string(forKey: projectKey) {
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        let files = FileManager.default
        let support = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true)
        let folder = support.appendingPathComponent("RAG 问答", isDirectory: true)
        try files.createDirectory(at: folder, withIntermediateDirectories: true,
                                  attributes: [.posixPermissions: 0o700])
        return folder
    }

    @objc private func start() {
        stop()
        show("正在打开知识库…")
        let bundle = Bundle.main
        let node: String?
        if linkedProject != nil {
            let paths = [bundle.object(forInfoDictionaryKey: "NodeExecutable") as? String,
                         "/opt/homebrew/bin/node", "/usr/local/bin/node"]
            node = paths.compactMap({ $0 }).first(where: FileManager.default.isExecutableFile(atPath:))
        } else {
            node = bundle.path(forAuxiliaryExecutable: "node")
        }
        guard let node,
              let script = bundle.path(forResource: "launch", ofType: "cjs", inDirectory: "server") else {
            show(linkedProject == nil ? "应用文件不完整，请重新安装。" : "请检查 Node.js 24+ 和应用文件。", failed: true)
            return
        }
        let child = Process()
        let output = Pipe()
        child.executableURL = URL(fileURLWithPath: node)
        do {
            let directory = try libraryDirectory()
            child.arguments = [script, directory.path]
            window.title = linkedProject == nil && UserDefaults.standard.string(forKey: projectKey) != nil
                ? "RAG 问答 — " + directory.lastPathComponent : "RAG 问答"
        } catch {
            show("无法创建本机资料库。\(error.localizedDescription)", failed: true)
            return
        }
        if linkedProject == nil {
            // Start with a clean profile even when opened from a developer shell.
            child.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory(),
                                 "TMPDIR": NSTemporaryDirectory(), "NEXT_TELEMETRY_DISABLED": "1"]
        }
        child.standardInput = Pipe()
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        server = child
        do {
            try child.run()
        } catch {
            show("无法启动本地服务。\(error.localizedDescription)", failed: true)
            return
        }
        Task {
            do {
                for try await line in output.fileHandleForReading.bytes.lines {
                    guard server === child else { return }
                    let parts = line.split(separator: " ", maxSplits: 1)
                    guard parts.count == 2 else { continue }
                    switch parts[0] {
                    case "DOC_RAG_READY":
                        guard let url = URL(string: String(parts[1])), url.scheme == "http",
                              url.host == "127.0.0.1" || url.host == "localhost",
                              let port = url.port, (1...65535).contains(port) else { continue }
                        origin = url
                        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
                    case "DOC_RAG_STARTING":
                        show(String(parts[1]))
                    case "DOC_RAG_ERROR":
                        show(String(parts[1]), failed: true)
                    default: break
                    }
                }
            } catch { /* A closed pipe also signals a stopped server. */ }
            if server === child && retry.isHidden {
                show("本地服务已停止，请重新连接。", failed: true)
            }
        }
    }

    private func stop() {
        origin = nil
        web.stopLoading()
        if let child = server, child.isRunning { child.terminate() }
        server = nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let local = origin != nil && url?.scheme == "http" && url?.host == origin?.host && url?.port == origin?.port
        decisionHandler(local ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        spinner.stopAnimation(nil)
        web.isHidden = false
        window.makeFirstResponder(web)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled {
            show("无法连接到本机工作台。\(error.localizedDescription)", failed: true)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { stop() }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
