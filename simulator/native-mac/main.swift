import AppKit
import AVFoundation

let app = NSApplication.shared
app.setActivationPolicy(.regular)
guard CommandLine.arguments.count == 2 else { exit(2) }
let dir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let clip = dir.appendingPathComponent("clip.wav")

final class RecorderWindow: NSObject, NSApplicationDelegate {
    var recorder: AVAudioRecorder?
    var started = Date.distantPast
    var armed = false
    var end = Date().addingTimeInterval(1200)
    let window = NSWindow(contentRect: NSRect(x:0,y:0,width:465,height:220),
        styleMask:[.titled,.closable,.miniaturizable], backing:.buffered, defer:false)
    let state = NSTextField(labelWithString:"未启用麦克风")
    let button = NSButton()

    // 通过原子写入文件回报状态，使 Node 桥接读取到完整的一条状态。
    func put(_ value: String) {
        try? value.write(to: dir.appendingPathComponent("status"), atomically: true, encoding: .utf8)
    }

    func stateLabel(_ label: String, _ wire: String) {
        state.stringValue = label
        put(wire)
    }

    // 初始化权限界面与命令轮询；启动应用本身不会开始录音。
    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "Echo Desk · Mac 录音助手"
        window.center()
        let name = NSTextField(labelWithString:"Mac 麦克风")
        name.font = .systemFont(ofSize:23, weight:.semibold)
        let hint = NSTextField(wrappingLabelWithString:"本人启用后，只有按住 Wokwi 蓝键才会录音。松手即停止；网页和手机不会收音。")
        state.textColor = .secondaryLabelColor
        button.title = "启用麦克风"
        button.bezelStyle = .rounded
        button.target = self
        button.action = #selector(toggleMic)
        let stack = NSStackView(views:[name,hint,state,button])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content=window.contentView!
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo:content.leadingAnchor,constant:26),
            stack.trailingAnchor.constraint(equalTo:content.trailingAnchor,constant:-26),
            stack.topAnchor.constraint(equalTo:content.topAnchor,constant:22),
        ])
        put("permission")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        Timer.scheduledTimer(withTimeInterval:0.035,repeats:true) { [weak self] _ in self?.poll() }
    }

    // 本人点击后才请求系统授权；已授权仅进入待录状态。
    @objc func toggleMic(){
        if armed {
            armed=false
            cancel()
            button.title="启用麦克风"
            stateLabel("麦克风已关闭","permission")
            return
        }
        button.isEnabled=false
        AVCaptureDevice.requestAccess(for:.audio) { [weak self] yes in
            DispatchQueue.main.async {
                guard let self else { return }
                self.button.isEnabled=true
                self.armed=yes
                self.button.title=yes ? "关闭麦克风" : "重试授权"
                self.stateLabel(yes ? "已启用，等待设备蓝键" : "麦克风未授权，请检查系统设置 → 隐私与安全性 → 麦克风",yes ? "ready" : "denied")
            }
        }
    }

    // 取消会停止采集并丢弃临时 WAV；这与正常结束的保留行为不同。
    func cancel() {
        recorder?.stop()
        recorder=nil
        try? FileManager.default.removeItem(at:clip)
    }

    // 正常停止会让录音器完成 WAV 写入，再通知桥接读取并同步。
    func stop() {
        guard let r=recorder else { return }
        r.stop()
        recorder=nil
        stateLabel("录音已结束，正在同步","saved")
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        cancel()
        put("closed")
    }

    // 读取消费一次的桥接命令；守住授权、单次时长和应用退出的边界。
    func poll() {
        guard Date() < end && FileManager.default.fileExists(atPath:dir.path) else { NSApp.terminate(nil); return }
        if recorder != nil && Date().timeIntervalSince(started) >= 120 { stop() }
        let control=dir.appendingPathComponent("command")
        guard let request=try? String(contentsOf:control,encoding:.utf8) else { return }
        try? FileManager.default.removeItem(at:control)
        switch request {
        case "QUIT": NSApp.terminate(nil)
        case "CANCEL":
            cancel()
            stateLabel(armed ? "已启用，等待设备蓝键" : "麦克风已关闭",armed ? "ready" : "permission")
        case "STOP": stop()
        case "START":
            guard recorder==nil,armed,AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { return }
            do {
                // 使用系统原生麦克风，以 16 kHz、16 位、单声道 PCM 保存。
                let r=try AVAudioRecorder(url:clip,settings:[
                    AVFormatIDKey:kAudioFormatLinearPCM, AVSampleRateKey:16000,
                    AVNumberOfChannelsKey:1, AVLinearPCMBitDepthKey:16,
                    AVLinearPCMIsBigEndianKey:false, AVLinearPCMIsFloatKey:false
                ])
                guard r.record(forDuration:120) else { stateLabel("录音未能启动","error"); return }
                started=Date()
                recorder=r
                stateLabel("正在录音，松手停止","recording")
            } catch { stateLabel("录音未能启动","error") }
        default: break
        }
    }
}
let delegate=RecorderWindow()
app.delegate=delegate
app.run()
