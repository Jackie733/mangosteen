import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  formatCheckLogErrorMessage,
  shouldFetchCheckLogOnExpand,
  type CheckLogEntryState,
} from "../../src/web/components/mangosteen/ChecksTab.tsx";
import { resolveContextHistoryViewState } from "../../src/web/components/mangosteen/ContextTab.tsx";
import { HubStateErrorState, HubStateLoadingState } from "../../src/web/components/mangosteen/LoadingStates.tsx";
import { resolveHubSidebarStatus } from "../../src/web/components/mangosteen/Sidebar.tsx";

describe("Gap 1: useHubStateQuery initial loading and first-load error states", () => {
  test("resolveHubSidebarStatus distinguishes loading, first-load error, and cached/ready states", () => {
    expect(resolveHubSidebarStatus({ hasData: false, isLoading: true, isError: false })).toBe("loading");
    expect(resolveHubSidebarStatus({ hasData: false, isLoading: false, isError: false })).toBe("loading");
    expect(resolveHubSidebarStatus({ hasData: false, isLoading: false, isError: true })).toBe("error");
    expect(resolveHubSidebarStatus({ hasData: true, isLoading: false, isError: false })).toBe("ready");
    // Background refresh failure when cached hub data already exists stays "ready" so QueryRefreshNotice handles it.
    expect(resolveHubSidebarStatus({ hasData: true, isLoading: false, isError: true })).toBe("ready");
  });

  test("HubStateLoadingState renders accessible loading placeholder without single-project fallback text", () => {
    const html = renderToStaticMarkup(<HubStateLoadingState />);
    expect(html).toContain('data-testid="hub-state-loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("当前项目");
  });

  test("HubStateErrorState renders role=alert error recovery notice with Retry button", () => {
    const html = renderToStaticMarkup(
      <HubStateErrorState message="HTTP 503: Hub unavailable" onRetry={() => {}} />,
    );
    expect(html).toContain('data-testid="hub-state-error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("工作台状态加载失败");
    expect(html).toContain("HTTP 503: Hub unavailable");
    expect(html).toContain('data-testid="hub-state-retry-btn"');
    expect(html).toContain("重试");
    expect(html).not.toContain("当前项目");
  });
});

describe("Gap 2: ContextTab historical context snapshot state resolution", () => {
  test("distinguishes no_runs, loading, error, true empty (null), and ready states", () => {
    expect(
      resolveContextHistoryViewState({
        hasRuns: false,
        selectedRunId: "",
        isPending: false,
        isError: false,
        error: null,
        hasContext: false,
      }),
    ).toEqual({ kind: "no_runs" });

    expect(
      resolveContextHistoryViewState({
        hasRuns: true,
        selectedRunId: "run-1",
        isPending: true,
        isError: false,
        error: null,
        hasContext: false,
      }),
    ).toEqual({ kind: "loading" });

    expect(
      resolveContextHistoryViewState({
        hasRuns: true,
        selectedRunId: "run-1",
        isPending: false,
        isError: true,
        error: new Error("HTTP 500: disk read failed"),
        hasContext: false,
      }),
    ).toEqual({ kind: "error", message: "HTTP 500: disk read failed" });

    expect(
      resolveContextHistoryViewState({
        hasRuns: true,
        selectedRunId: "run-1",
        isPending: false,
        isError: true,
        error: null,
        hasContext: false,
      }),
    ).toEqual({ kind: "error", message: "加载历史上下文快照失败" });

    // True empty (HTTP 200 with context: null) is distinct from error.
    expect(
      resolveContextHistoryViewState({
        hasRuns: true,
        selectedRunId: "run-1",
        isPending: false,
        isError: false,
        error: null,
        hasContext: false,
      }),
    ).toEqual({ kind: "empty" });

    expect(
      resolveContextHistoryViewState({
        hasRuns: true,
        selectedRunId: "run-1",
        isPending: false,
        isError: false,
        error: null,
        hasContext: true,
      }),
    ).toEqual({ kind: "ready" });

    // Preserve loaded snapshot if a background refetch fails.
    expect(
      resolveContextHistoryViewState({
        hasRuns: true,
        selectedRunId: "run-1",
        isPending: false,
        isError: true,
        error: new Error("transient error"),
        hasContext: true,
      }),
    ).toEqual({ kind: "ready" });
  });
});

describe("Gap 3: ChecksTab check log fetch/retry state helpers", () => {
  test("retries on expand after error without caching failure, while preserving loaded logs including empty output", () => {
    const states: Array<[CheckLogEntryState | undefined, boolean]> = [
      [undefined, true],
      [{ status: "idle" }, true],
      [{ status: "error", message: "HTTP 500" }, true],
      [{ status: "loading" }, false],
      [{ status: "loaded", log: "" }, false],
      [{ status: "loaded", log: "PASS 12 tests" }, false],
    ];
    for (const [entry, expected] of states) {
      expect(shouldFetchCheckLogOnExpand(entry)).toBe(expected);
    }
  });

  test("formatCheckLogErrorMessage surfaces error detail with clean fallback", () => {
    expect(formatCheckLogErrorMessage(new Error("未找到该检查项的原始日志"))).toBe("未找到该检查项的原始日志");
    expect(formatCheckLogErrorMessage(new Error("   "))).toBe("无法读取日志");
    expect(formatCheckLogErrorMessage("unexpected")).toBe("无法读取日志");
  });
});
