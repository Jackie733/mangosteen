import AVFoundation
import Foundation
import MangosteenDesignSystem
import Observation
import Speech

/// Non-isolated bridge helpers so Objective-C / CoreAudio / TCC completion callbacks
/// invoked on background or realtime audio threads NEVER inherit `@MainActor` executor checks
/// under Swift 6 strict concurrency.
private enum SpeechAudioBridge {
    static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }

    static func installTap(
        on inputNode: AVAudioInputNode,
        request: SFSpeechAudioBufferRecognitionRequest
    ) {
        let outputFormat = inputNode.outputFormat(forBus: 0)
        let tapFormat: AVAudioFormat? = (outputFormat.sampleRate > 0 && outputFormat.channelCount > 0)
            ? outputFormat
            : nil
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: tapFormat) { buffer, _ in
            request.append(buffer)
        }
    }

    static func startRecognitionTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onResult: @escaping @Sendable (String, Bool) -> Void,
        onError: @escaping @Sendable (String) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            if let result {
                onResult(result.bestTranscription.formattedString, result.isFinal)
            }
            if let error {
                onError(error.localizedDescription)
            }
        }
    }
}

/// Native on-device / system speech recognition controller for single-tap hands-free voice dictation
/// inside Quick Compose and Task Composer (100% Free Apple ID compatible).
@MainActor
@Observable
final class SpeechDictationController {
    private(set) var isRecording = false
    private(set) var errorMessage: String?

    @ObservationIgnored private var audioEngine = AVAudioEngine()
    @ObservationIgnored private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var recognitionTask: SFSpeechRecognitionTask?
    @ObservationIgnored private let speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()

    func toggle(currentText: String, onUpdate: @escaping @MainActor (String) -> Void) {
        if isRecording {
            stop()
        } else {
            Task { await start(prefix: currentText, onUpdate: onUpdate) }
        }
    }

    func stop() {
        let wasActive = isRecording || recognitionTask != nil || audioEngine.isRunning
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionRequest = nil
        recognitionTask = nil
        isRecording = false
        if wasActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            PlumHaptics.light()
        }
    }

    private func start(prefix: String, onUpdate: @escaping @MainActor (String) -> Void) async {
        errorMessage = nil

        let speechStatus = await SpeechAudioBridge.requestSpeechAuthorization()
        guard speechStatus == .authorized else {
            errorMessage = "请在系统设置中允许语音识别权限"
            return
        }

        let micAllowed = await AVAudioApplication.requestRecordPermission()
        guard micAllowed else {
            errorMessage = "请在系统设置中允许麦克风权限"
            return
        }

        guard let recognizer = speechRecognizer, recognizer.isAvailable else {
            errorMessage = "当前语音识别服务暂不可用"
            return
        }

        stop()

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            // Recreate engine cleanly after audio session activation so hardware format is always valid.
            audioEngine = AVAudioEngine()
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            self.recognitionRequest = request

            SpeechAudioBridge.installTap(on: audioEngine.inputNode, request: request)

            audioEngine.prepare()
            try audioEngine.start()
            isRecording = true
            PlumHaptics.soft()

            let basePrefix = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
            recognitionTask = SpeechAudioBridge.startRecognitionTask(
                recognizer: recognizer,
                request: request,
                onResult: { [weak self] spoken, isFinal in
                    let combined = basePrefix.isEmpty ? spoken : "\(basePrefix) \(spoken)"
                    Task { @MainActor in
                        guard let self, self.isRecording else { return }
                        onUpdate(combined)
                        if isFinal {
                            self.stop()
                        }
                    }
                },
                onError: { [weak self] message in
                    Task { @MainActor in
                        guard let self, self.isRecording else { return }
                        self.errorMessage = message
                        self.stop()
                    }
                }
            )
        } catch {
            errorMessage = "无法启动麦克风：\(error.localizedDescription)"
            stop()
        }
    }
}
