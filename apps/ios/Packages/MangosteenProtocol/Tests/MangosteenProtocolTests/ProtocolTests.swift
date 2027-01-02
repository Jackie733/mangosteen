import Foundation
import MangosteenCrypto
import XCTest
@testable import MangosteenProtocol

final class ProtocolTests: XCTestCase {
    func testPairingURIAndDeepLinkParsing() throws {
        let keyPair = X25519KeyPair.generate()
        let pubB64 = Base64URL.encode(keyPair.publicKey)
        let raw = "mangosteen://pair#v=1&rid=rt-ubuntu-1&rpk=\(pubB64)&inv=inv-abcdef1234567890&relay=wss%3A%2F%2Frelay.example.com%2Fv1&lan=192.168.1.5%3A4318"
        let parsed = try ParsedPairingURI.parse(raw)
        XCTAssertEqual(parsed.runtimeId, "rt-ubuntu-1")
        XCTAssertEqual(parsed.inviteId, "inv-abcdef1234567890")
        XCTAssertEqual(parsed.relayUrl, "wss://relay.example.com/v1")
        XCTAssertEqual(parsed.lanAddress, "192.168.1.5:4318")
        XCTAssertEqual(parsed.runtimePublicKey, keyPair.publicKey)

        let openUrl = URL(string: "mangosteen://open?v=1&rid=rt-ubuntu-1&pid=proj-1&tid=task-abc123&eid=ELI-1&kind=approval")!
        XCTAssertEqual(
            MobileDeepLink.parse(openUrl),
            .openTask(runtimeId: "rt-ubuntu-1", projectId: "proj-1", taskId: "task-abc123", elicitationId: "ELI-1", kind: "approval")
        )
    }

    func testCrossDeviceInboxIsolatesIdenticalProjectAndTaskIdsAcrossRuntimes() {
        let ubuntuTask = UnifiedInboxEntry(
            key: RuntimeTaskKey(runtimeId: "rt-ubuntu", projectId: "demo", taskId: "task-111111"),
            runtimeName: "Ubuntu",
            projectName: "Mangosteen",
            task: MobileTaskSummary(id: "task-111111", title: "Ubuntu Task", derivedStatus: .needsAttention, isRunning: true, waitingElicitationCount: 1, updatedAt: 100),
            derivedStatus: .needsAttention,
            isRunning: true,
            isRuntimeOnline: true
        )
        let wslTaskSameIds = UnifiedInboxEntry(
            key: RuntimeTaskKey(runtimeId: "rt-wsl", projectId: "demo", taskId: "task-111111"),
            runtimeName: "Windows WSL",
            projectName: "Mangosteen",
            task: MobileTaskSummary(id: "task-111111", title: "WSL Task", derivedStatus: .checksFailed, isRunning: false, updatedAt: 200),
            derivedStatus: .checksFailed,
            isRunning: false,
            isRuntimeOnline: false
        )

        let merged = mergeCrossDeviceInbox(entries: [wslTaskSameIds, ubuntuTask, ubuntuTask])
        XCTAssertEqual(merged.attention.count, 2)
        XCTAssertEqual(merged.attention[0].key.runtimeId, "rt-ubuntu")
        XCTAssertEqual(merged.attention[1].key.runtimeId, "rt-wsl")
        XCTAssertEqual(merged.onlineBadgeCount, 1)
    }

    func testUnifiedDiffParserExtractsExactLineNumbers() {
        let diff = """
        diff --git a/src/session.ts b/src/session.ts
        index 111..222 100644
        --- a/src/session.ts
        +++ b/src/session.ts
        @@ -12,4 +12,5 @@ function retry(message) {
         function retry(message) {
        -  const id = nextId()
        +  const id = message.id
        +  if (confirmed.has(id)) return
           send({ ...message, id })
         }
        """
        let files = UnifiedDiffParser.parse(diff)
        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(files[0].path, "src/session.ts")
        XCTAssertEqual(files[0].additions, 2)
        XCTAssertEqual(files[0].deletions, 1)

        let added = files[0].lines.filter { $0.kind == .addition }
        XCTAssertEqual(added.map(\.newLine), [13, 14])
        let deleted = files[0].lines.filter { $0.kind == .deletion }
        XCTAssertEqual(deleted.map(\.oldLine), [13])
    }

    func testElicitationRiskClassificationAndValidation() {
        let confirmItem = PendingElicitationItem(
            elicitationId: "ELI-1",
            runId: "run-1",
            root: nil,
            projectId: "p1",
            taskId: "task-1",
            action: "turn",
            harness: "codex",
            toolCallId: nil,
            mode: "form",
            source: "acp_elicitation",
            url: nil,
            serverName: nil,
            message: "允许联网运行回归测试？",
            fields: [],
            requestedAt: 1000
        )
        XCTAssertEqual(ElicitationHelper.classifyRisk(confirmItem), .highRisk)

        let field = ElicitationField(
            key: "layout",
            kind: "single_select",
            header: "侧栏布局",
            title: "默认布局",
            description: nil,
            required: true,
            options: [ElicitationOption(value: "rail", label: "自动收起为图标栏", description: nil, recommended: true)],
            defaultValue: nil,
            customFieldKey: "layout_custom",
            customPlaceholder: "自定义",
            customReplacesSelection: true,
            secret: nil,
            minLength: nil,
            maxLength: nil,
            minItems: nil,
            maxItems: nil,
            minimum: nil,
            maximum: nil,
            integer: nil
        )
        XCTAssertNotNil(ElicitationHelper.validate(fields: [field], stringValues: [:], multiValues: [:], boolValues: [:], customValues: [:]))
        XCTAssertNil(ElicitationHelper.validate(fields: [field], stringValues: ["layout": "rail"], multiValues: [:], boolValues: [:], customValues: [:]))
        XCTAssertNil(ElicitationHelper.validate(fields: [field], stringValues: [:], multiValues: [:], boolValues: [:], customValues: ["layout": "始终隐藏"]))
    }

    func testDecodesRustHubSnapshotWithHarnessIdAndSupportedEfforts() throws {
        let json = """
        {
          "protocolVersion": 1,
          "runtimeId": "rt-mac-1",
          "instanceNonce": "nonce-1",
          "currentSeq": 42,
          "hostName": "MacBook",
          "client": {
            "id": "mob-1",
            "name": "iPhone",
            "policy": {
              "projectScope": "all",
              "allowedProjectIds": [],
              "canChat": true,
              "canElicit": true,
              "canDeliver": true,
              "canTerminal": false
            }
          },
          "generalWorkspace": {
            "id": "__general__",
            "name": "通用会话",
            "openCount": 0,
            "attentionCount": 0,
            "runningCount": 0,
            "openTasks": []
          },
          "projects": [
            {
              "id": "demo-1",
              "name": "demo-service",
              "openCount": 1,
              "attentionCount": 0,
              "runningCount": 0,
              "openTasks": [
                {
                  "id": "task-abc",
                  "title": "Demo Task",
                  "status": "open",
                  "derivedStatus": "ready_to_deliver",
                  "isRunning": false,
                  "waitingElicitationCount": 0,
                  "branch": "task/abc",
                  "diffStats": { "additions": 10, "deletions": 2, "filesChanged": 1 },
                  "updatedAt": 1798896465283
                }
              ]
            }
          ],
          "inbox": {
            "attention": [],
            "running": [],
            "attentionCount": 0,
            "runningCount": 0
          },
          "harnesses": [
            {
              "id": "codex",
              "label": "Codex CLI",
              "installed": true,
              "models": [
                {
                  "id": "gpt-6.3-astra",
                  "label": "GPT-6.3-Astra",
                  "supportedEfforts": ["low", "medium", "high"]
                }
              ]
            }
          ],
          "activeRuns": [],
          "pendingElicitations": []
        }
        """
        let snap = try JSONDecoder().decode(MobileSnapshotResponse.self, from: Data(json.utf8))
        XCTAssertEqual(snap.projects.count, 1)
        XCTAssertEqual(snap.projects[0].openTasks?.count, 1)
        XCTAssertEqual(snap.harnesses?.first?.name, "Codex CLI")
        XCTAssertEqual(snap.harnesses?.first?.available, true)
        XCTAssertEqual(snap.harnesses?.first?.models?.first?.model, "gpt-6.3-astra")
        XCTAssertEqual(snap.harnesses?.first?.models?.first?.reasoningEfforts, ["low", "medium", "high"])
        XCTAssertEqual(ModelVendor.resolve(harnessId: "codex", modelId: "gpt-6.3-astra", provider: "openai-codex"), .openAi)
        XCTAssertEqual(ModelVendor.resolve(harnessId: "agy", modelId: "claude-sonnet-4-5", provider: "anthropic"), .anthropic)
        XCTAssertEqual(ModelVendor.resolve(harnessId: "agy", modelId: "gemini-3-pro", provider: nil), .google)
        XCTAssertEqual(ModelVendor.resolve(harnessId: nil, modelId: "deepseek-r1", provider: nil), .deepSeek)
        XCTAssertEqual(ReasoningEffortCatalog.labelZh("xhigh"), "极高")
        XCTAssertTrue(ReasoningEffortCatalog.isHighEffort("high"))
        XCTAssertFalse(ReasoningEffortCatalog.isHighEffort("low"))
    }
}
