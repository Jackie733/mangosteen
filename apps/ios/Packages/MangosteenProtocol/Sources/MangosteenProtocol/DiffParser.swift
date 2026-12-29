import Foundation

public struct ParsedDiffLine: Identifiable, Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case hunkHeader
        case context
        case addition
        case deletion
    }

    public let id: Int
    public let kind: Kind
    public let oldLine: Int?
    public let newLine: Int?
    public let text: String

    public var referenceLineNumber: Int? {
        newLine ?? oldLine
    }
}

public struct ParsedFileDiff: Identifiable, Sendable, Equatable {
    public var id: String { path }
    public let path: String
    public let additions: Int
    public let deletions: Int
    public let lines: [ParsedDiffLine]

    public var shortName: String {
        (path as NSString).lastPathComponent
    }
}

/// Pure Swift unified Git diff parser producing per-file single-column lines with exact old/new line numbers
/// for Screen #10 (`DiffView`) and 1-tap line citation back into the Composer draft.
public enum UnifiedDiffParser {
    public static func parse(_ rawDiff: String) -> [ParsedFileDiff] {
        guard !rawDiff.isEmpty else { return [] }
        let rawLines = rawDiff.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var files: [ParsedFileDiff] = []
        var currentPath: String?
        var currentLines: [ParsedDiffLine] = []
        var additions = 0
        var deletions = 0
        var oldLine = 0
        var newLine = 0
        var inHunk = false
        var lineCounter = 0

        func flushCurrent() {
            guard let path = currentPath else { return }
            files.append(ParsedFileDiff(path: path, additions: additions, deletions: deletions, lines: currentLines))
            currentPath = nil
            currentLines = []
            additions = 0
            deletions = 0
            inHunk = false
        }

        for line in rawLines {
            if line.hasPrefix("diff --git ") {
                flushCurrent()
                currentPath = extractPathFromDiffHeader(line)
                continue
            }
            if line.hasPrefix("+++ b/") {
                let candidate = String(line.dropFirst(6))
                if !candidate.isEmpty { currentPath = candidate }
                continue
            }
            if line.hasPrefix("--- ") || line.hasPrefix("index ") || line.hasPrefix("new file mode")
                || line.hasPrefix("deleted file mode") || line.hasPrefix("similarity index")
                || line.hasPrefix("rename from") || line.hasPrefix("rename to")
                || line.hasPrefix("Binary files") {
                continue
            }
            if line.hasPrefix("@@ ") {
                inHunk = true
                let parsed = parseHunkNumbers(line)
                oldLine = parsed.oldStart
                newLine = parsed.newStart
                lineCounter += 1
                currentLines.append(ParsedDiffLine(id: lineCounter, kind: .hunkHeader, oldLine: nil, newLine: nil, text: line))
                continue
            }
            guard inHunk else { continue }

            if line.hasPrefix("+") {
                additions += 1
                lineCounter += 1
                currentLines.append(ParsedDiffLine(
                    id: lineCounter,
                    kind: .addition,
                    oldLine: nil,
                    newLine: newLine,
                    text: String(line.dropFirst())
                ))
                newLine += 1
            } else if line.hasPrefix("-") {
                deletions += 1
                lineCounter += 1
                currentLines.append(ParsedDiffLine(
                    id: lineCounter,
                    kind: .deletion,
                    oldLine: oldLine,
                    newLine: nil,
                    text: String(line.dropFirst())
                ))
                oldLine += 1
            } else if line.hasPrefix(" ") {
                lineCounter += 1
                currentLines.append(ParsedDiffLine(
                    id: lineCounter,
                    kind: .context,
                    oldLine: oldLine,
                    newLine: newLine,
                    text: String(line.dropFirst())
                ))
                oldLine += 1
                newLine += 1
            } else if line.hasPrefix("\\ No newline") {
                continue
            }
        }

        flushCurrent()
        return files
    }

    private static func extractPathFromDiffHeader(_ header: String) -> String {
        // diff --git a/src/foo.ts b/src/foo.ts
        if let range = header.range(of: " b/") {
            return String(header[range.upperBound...])
        }
        return header.replacingOccurrences(of: "diff --git ", with: "")
    }

    private static func parseHunkNumbers(_ header: String) -> (oldStart: Int, newStart: Int) {
        // @@ -12,6 +12,9 @@ optional context
        var oldStart = 1
        var newStart = 1
        let parts = header.split(separator: " ")
        for part in parts {
            if part.hasPrefix("-"), let num = Int(part.dropFirst().split(separator: ",").first ?? "") {
                oldStart = num
            } else if part.hasPrefix("+"), let num = Int(part.dropFirst().split(separator: ",").first ?? "") {
                newStart = num
            }
        }
        return (oldStart, newStart)
    }
}
