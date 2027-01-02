import Foundation
import XCTest
@testable import MangosteenDesignSystem

final class DesignSystemTests: XCTestCase {
    func testParsesRichMarkdownAST() {
        let md = """
        # Plan Overview

        Summary paragraph with **bold** and `inline`.

        - [x] First done item
        - [ ] Second pending item

        1. Step one
        2. Step two

        > Quoted architectural constraint

        | Key | Value |
        | --- | --- |
        | Mode | Auto |

        ```swift
        struct Demo {
            let count = 42
        }
        ```
        """

        let blocks = PlumMarkdownParser.parse(md)
        XCTAssertEqual(blocks.count, 7)

        if case .heading(_, let level, _) = blocks[0] {
            XCTAssertEqual(level, 1)
        } else {
            XCTFail("Expected heading at index 0")
        }

        if case .unorderedList(_, let items) = blocks[2] {
            XCTAssertEqual(items.count, 2)
            XCTAssertEqual(items[0].checkbox, true)
            XCTAssertEqual(items[1].checkbox, false)
        } else {
            XCTFail("Expected unordered task list at index 2")
        }

        if case .table(_, let headers, let rows) = blocks[5] {
            XCTAssertEqual(headers.count, 2)
            XCTAssertEqual(rows.count, 1)
        } else {
            XCTFail("Expected GFM table at index 5")
        }

        if case .codeBlock(_, let lang, let code) = blocks[6] {
            XCTAssertEqual(lang, "swift")
            XCTAssertTrue(code.contains("struct Demo"))
        } else {
            XCTFail("Expected fenced code block at index 6")
        }
    }

    func testHandlesDanglingStreamingCodeFence() {
        let partial = "Streaming:\n\n```rust\nfn main() {\n    println!(\"hi\");"
        let blocks = PlumMarkdownParser.parse(partial)
        XCTAssertEqual(blocks.count, 2)
        if case .codeBlock(_, let lang, let code) = blocks[1] {
            XCTAssertEqual(lang, "rust")
            XCTAssertTrue(code.contains("fn main()"))
        } else {
            XCTFail("Expected closed code block for streaming safety")
        }
    }

    func testHighlightsCodeAndInfersLanguages() {
        let highlighted = PlumSyntaxHighlighter.highlight("let x = \"hello\" // note", language: "swift")
        XCTAssertEqual(String(highlighted.characters), "let x = \"hello\" // note")
        XCTAssertEqual(PlumSyntaxHighlighter.language(forPath: "crates/mgs-core/src/lib.rs"), "rust")
        XCTAssertEqual(PlumSyntaxHighlighter.language(forPath: "Apps/TaskChatView.swift"), "swift")
        XCTAssertEqual(PlumSyntaxHighlighter.language(forPath: "web/app.tsx"), "ts")
    }

    func testFormatsRelativeTimes() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        XCTAssertEqual(PlumRelativeTime.short(epochMs: (now.timeIntervalSince1970 - 15) * 1000, now: now), "刚刚")
        XCTAssertEqual(PlumRelativeTime.short(epochMs: (now.timeIntervalSince1970 - 240) * 1000, now: now), "4m")
        XCTAssertEqual(PlumRelativeTime.short(epochMs: (now.timeIntervalSince1970 - 7200) * 1000, now: now), "2h")
        XCTAssertEqual(PlumRelativeTime.duration(ms: 850), "850ms")
        XCTAssertEqual(PlumRelativeTime.duration(ms: 14200), "14.2s")
        XCTAssertEqual(PlumRelativeTime.duration(ms: 84000), "1m 24s")
    }
}
