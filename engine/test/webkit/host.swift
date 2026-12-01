// A WebKit host for measuring a page as jetsam does (#255): the system's WebKit (the same engine as this Mac's
// Safari, and the one Chrome on an iPhone embeds) in a window of the asked size, its WebContent process known by pid.
// test/webkit.mjs builds it with `swiftc` and speaks to it by lines of JSON:
//
//   in (stdin):  {"id": 1, "js": "<the body of an async function>"}   its value, as JSON, comes back as {"id": 1, "value": …}
//                {"id": 2, "go": "<url>"}                              load another page; answered when it has loaded
//                {"id": 3, "shot": "<file.png>"}                       a picture of the window as it is on screen
//   out (stdout): {"ready": {...}} once, {"sample": {...}} every second, {"gone": {...}} if the WebContent process ends,
//                 and the answers.
//
// A sample is each process's `phys_footprint` (what jetsam counts) and the most it has been (`lifetime_max`), read by
// `proc_pid_rusage`: the page's WebContent process, where WebGPU's buffers and textures are charged (a probe: 1 GB of
// buffers moved WebContent from 10 to 1613 MB and the GPU process not at all), and the GPU process.
//
//   host <url> --width 440 --height 755 [--script <document-start user script file>] [--ua <user agent>]
import AppKit
import WebKit

setvbuf(stdout, nil, _IOLBF, 0)
let args = CommandLine.arguments
func opt(_ name: String) -> String? { args.firstIndex(of: "--\(name)").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
func say(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj), let line = String(data: data, encoding: .utf8) else { return }
  print(line)
}
func footprint(_ pid: Int32) -> [String: Any] {
  var r = rusage_info_v4()
  let ok = withUnsafeMutablePointer(to: &r) { $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V4, $0) } }
  return ok == 0 ? ["pid": Int(pid), "footprint": r.ri_phys_footprint, "max": r.ri_lifetime_max_phys_footprint] : ["pid": Int(pid), "footprint": NSNull(), "max": NSNull()]
}
/** The WebKit GPU processes now running (to tell ours by the one that is new). */
func gpuPids() -> Set<Int32> {
  let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep"); p.arguments = ["-f", "com.apple.WebKit.GPU.xpc"]
  let o = Pipe(); p.standardOutput = o
  try? p.run(); p.waitUntilExit()
  return Set((String(data: o.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "").split(separator: "\n").compactMap { Int32($0) })
}

// (Before any web view: the GPU process this host starts is the one not running yet.)
let before = gpuPids()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// Never napped or throttled: a page in a window no one looks at draws less and so holds less.
let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled, .idleDisplaySleepDisabled, .latencyCritical], reason: "measuring a page")
let width = Double(opt("width") ?? "440")!, height = Double(opt("height") ?? "755")!
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
if let file = opt("script"), let source = try? String(contentsOfFile: file, encoding: .utf8) {
  config.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
}
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
if let ua = opt("ua") { view.customUserAgent = ua }
let window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
window.title = "voxelwright webkit host"
window.contentView = view
window.level = .floating
window.setFrameOrigin(NSPoint(x: 40, y: 40))
window.orderFrontRegardless()

final class Loads: NSObject, WKNavigationDelegate {
  var waiting: [Int] = []
  func webView(_ w: WKWebView, didFinish _: WKNavigation!) { for id in waiting { say(["id": id, "value": "loaded"]) }; waiting = [] }
  func webView(_ w: WKWebView, didFail _: WKNavigation!, withError e: Error) { for id in waiting { say(["id": id, "error": e.localizedDescription]) }; waiting = [] }
  func webView(_ w: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError e: Error) { for id in waiting { say(["id": id, "error": e.localizedDescription]) }; waiting = [] }
  func webViewWebContentProcessDidTerminate(_ w: WKWebView) { say(["gone": ["pid": Int(content), "at": Date().timeIntervalSince1970 * 1000]]) }
}
let loads = Loads()
view.navigationDelegate = loads

var content: Int32 = -1, gpu: Int32 = -1
view.load(URLRequest(url: URL(string: args[1])!))

func pidNow() -> Int32 { Int32(view.value(forKey: "_webProcessIdentifier") as? Int ?? -1) }
var ready = false
Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
  let now = pidNow()
  if now > 0 { content = now }
  if gpu <= 0 { gpu = gpuPids().subtracting(before).min() ?? -1 }
  if !ready && content > 0 {
    ready = true
    say(["ready": ["content": Int(content), "gpu": Int(gpu), "window": window.windowNumber, "host": Int(getpid())]])
  }
  if content > 0 { say(["sample": ["t": Date().timeIntervalSince1970 * 1000, "content": footprint(content), "gpu": gpu > 0 ? footprint(gpu) as Any : NSNull() as Any]]) }
}

func answer(_ id: Int, _ result: Result<Any, Error>) {
  switch result {
  case .success(let v): say(["id": id, "value": v is NSNull ? NSNull() : v])
  case .failure(let e): say(["id": id, "error": (e as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? e.localizedDescription])
  }
}
func handle(_ line: String) {
  guard let data = line.data(using: .utf8), let cmd = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let id = cmd["id"] as? Int else { return }
  if let js = cmd["js"] as? String {
    view.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { answer(id, $0.map { $0 as Any }) }
  } else if let url = cmd["go"] as? String, let u = URL(string: url) {
    loads.waiting.append(id); view.load(URLRequest(url: u))
  } else if let file = cmd["shot"] as? String {
    // The window as the screen shows it (a snapshot of the view leaves a WebGPU canvas blank).
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture"); p.arguments = ["-x", "-o", "-l", String(window.windowNumber), file]
    do { try p.run(); p.waitUntilExit(); say(["id": id, "value": p.terminationStatus == 0 ? file : NSNull()]) } catch { say(["id": id, "error": "\(error)"]) }
  }
}
// Commands from stdin, read off the main thread and run on it.
Thread.detachNewThread {
  while let line = readLine() { DispatchQueue.main.async { handle(line) } }
  DispatchQueue.main.async { ProcessInfo.processInfo.endActivity(activity); exit(0) }
}
app.run()
