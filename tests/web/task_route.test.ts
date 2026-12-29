import { describe, expect, test } from "bun:test";
import type { HubStateResponse } from "../../src/web/api.ts";
import {
  buildPublicTaskShareUrl,
  buildTaskRouteUrl,
  isDesktopLoopbackShareOrigin,
  isValidRemoteProjectId,
  parseRemoteRoute,
  parseTaskRoute,
} from "../../src/web/lib/taskRoute.ts";
import { resolveMobileRouteAvailability } from "../../src/web/mobile/MobileShell.tsx";

describe("taskRoute URL helpers", () => {
  test("parses task and project query parameters", () => {
    expect(parseTaskRoute("")).toEqual({ projectId: null, taskId: null });
    expect(parseTaskRoute("?task=task-abc123")).toEqual({ projectId: null, taskId: "task-abc123" });
    expect(parseTaskRoute("?project=proj-1&task=task-abc123")).toEqual({
      projectId: "proj-1",
      taskId: "task-abc123",
    });
    expect(parseTaskRoute("?project=%20%20&task=task-xyz")).toEqual({
      projectId: null,
      taskId: "task-xyz",
    });
  });

  test("builds relative URLs while preserving unrelated params and hash", () => {
    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/", { projectId: null, taskId: "task-123" }),
    ).toBe("/?task=task-123");

    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/?foo=bar#section", {
        projectId: "proj-a",
        taskId: "task-123",
      }),
    ).toBe("/?foo=bar&project=proj-a&task=task-123#section");

    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/?project=proj-a&task=task-123&foo=bar", {
        projectId: "proj-a",
        taskId: null,
      }),
    ).toBe("/?project=proj-a&foo=bar");

    expect(
      buildTaskRouteUrl("http://127.0.0.1:4318/?project=proj-a&task=task-123", {
        projectId: null,
        taskId: null,
      }),
    ).toBe("/");
  });
});

describe("strict mobile remote route parsing (M1)", () => {
  test("accepts valid unscoped and exact-single remote-scoped project IDs", () => {
    expect(parseRemoteRoute("")).toEqual({ projectId: null, taskId: null });
    expect(parseRemoteRoute("?from=feishu")).toEqual({ projectId: null, taskId: null });
    expect(parseRemoteRoute("?project=app-123")).toEqual({ projectId: "app-123", taskId: null });
    expect(parseRemoteRoute("?project=app-123&task=task-abc123&from=feishu")).toEqual({
      projectId: "app-123",
      taskId: "task-abc123",
    });
    expect(parseRemoteRoute("?project=wsl%3A%3Ademo&task=task-abc123")).toEqual({
      projectId: "wsl::demo",
      taskId: "task-abc123",
    });
    expect(parseRemoteRoute("?project=wsl-1%3A%3Aapp_repo-a1b2c3d4&task=task-abc123&from=feishu")).toEqual({
      projectId: "wsl-1::app_repo-a1b2c3d4",
      taskId: "task-abc123",
    });
    expect(parseRemoteRoute("?project=mac-mini::demo")).toEqual({
      projectId: "mac-mini::demo",
      taskId: null,
    });
    expect(parseRemoteRoute("?project=__general__&task=task-abc123")).toEqual({
      projectId: "__general__",
      taskId: "task-abc123",
    });
  });

  test("strictly rejects local::, empty segments, nested prefixes, duplicates, missing project, and path traversal", () => {
    const rejectedSearches = [
      // task without project
      "?task=task-abc123",
      "?project=&task=task-abc123",
      "?project=%20&task=task-abc123",
      // duplicate query params
      "?project=a&project=b",
      "?project=wsl%3A%3Ademo&project=wsl%3A%3Ademo",
      "?project=a&task=task-abc123&task=task-abc123",
      "?project=wsl%3A%3Ademo&task=task-abc123&task=task-def456",
      // local:: prefix forbidden
      "?project=local::demo",
      "?project=local%3A%3Ademo&task=task-abc123",
      // empty segments & extra colons
      "?project=::foo",
      "?project=foo::",
      "?project=::",
      "?project=foo::::bar",
      "?project=wsl:::demo",
      "?project=wsl::demo:",
      "?project=:wsl::demo",
      "?project=remote%3Arepo",
      // nested prefixes
      "?project=a::b::c",
      "?project=wsl::sub::demo&task=task-abc123",
      // invalid remote node IDs (uppercase, leading dash, underscore, > 32 chars)
      "?project=WSL::demo&task=task-abc123",
      "?project=-wsl::demo&task=task-abc123",
      "?project=wsl_1::demo&task=task-abc123",
      `?project=${"a".repeat(33)}::demo&task=task-abc123`,
      // path traversal & slashes
      "?project=..&task=task-abc123",
      "?project=../secret&task=task-abc123",
      "?project=wsl::..&task=task-abc123",
      "?project=wsl::../secret&task=task-abc123",
      "?project=wsl::a/b&task=task-abc123",
      "?project=wsl::a%5Cb&task=task-abc123",
      "?project=../wsl::demo&task=task-abc123",
      "?project=a&task=..%2Fsecret",
      "?project=wsl::demo&task=",
      // whitespace padding
      "?project=%20wsl::demo&task=task-abc123",
      "?project=wsl::demo%20&task=task-abc123",
    ];

    for (const search of rejectedSearches) {
      expect(parseRemoteRoute(search)).toBeNull();
    }

    expect(isValidRemoteProjectId("wsl::demo")).toBe(true);
    expect(isValidRemoteProjectId("local::demo")).toBe(false);
    expect(isValidRemoteProjectId("a::b::c")).toBe(false);
    expect(isValidRemoteProjectId("wsl::../demo")).toBe(false);
  });

  test("never generates public share links from desktop loopback or *.localhost bridge origins", () => {
    expect(isDesktopLoopbackShareOrigin("http://127.0.0.1:43180", true)).toBe(true);
    expect(isDesktopLoopbackShareOrigin("http://localhost:43180", true)).toBe(true);
    expect(isDesktopLoopbackShareOrigin("http://p-abc12345.localhost:43180", true)).toBe(true);
    expect(isDesktopLoopbackShareOrigin("http://agg-abc12345.localhost:43180", true)).toBe(true);
    expect(isDesktopLoopbackShareOrigin("http://127.0.0.1:4318", false)).toBe(false);

    // Desktop bridge origin -> returns null
    expect(
      buildPublicTaskShareUrl(
        { projectId: "demo", taskId: "task-abc123" },
        { origin: "http://p-abc12345.localhost:43180", desktopApp: true },
      ),
    ).toBeNull();
    expect(
      buildPublicTaskShareUrl(
        { projectId: "demo", taskId: "task-abc123" },
        { origin: "http://127.0.0.1:43180", desktopApp: true },
      ),
    ).toBeNull();

    // Browser / Mobile HTTPS gateway origin -> builds exact link including remote scope
    expect(
      buildPublicTaskShareUrl(
        { projectId: "wsl::demo", taskId: "task-abc123" },
        { origin: "https://mgs.example.com", desktopApp: false },
      ),
    ).toBe("https://mgs.example.com/?project=wsl%3A%3Ademo&task=task-abc123");

    // Invalid project IDs never produce share links even on HTTPS origins
    expect(
      buildPublicTaskShareUrl(
        { projectId: "local::demo", taskId: "task-abc123" },
        { origin: "https://mgs.example.com", desktopApp: false },
      ),
    ).toBeNull();
  });

  test("MobileShell route availability never falls back from missing remote project to same-named local project", () => {
    const hubWithLocalDemoOnly: HubStateResponse = {
      hubMode: true,
      activeProjectId: "demo",
      projects: [
        {
          id: "demo",
          name: "demo",
          root: "/home/ubuntu/demo",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          nodeId: "local",
          nodeName: "Ubuntu",
          nodeOnline: true,
        },
        {
          id: "wsl::offline-repo",
          name: "offline-repo",
          root: "/home/wsl/offline-repo",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          nodeId: "wsl",
          nodeName: "Windows WSL",
          nodeOnline: false,
        },
      ],
      harnesses: [],
      outputLanguage: "zh-CN",
      activeRuns: [],
      pendingElicitations: [],
      cooldownCount: 0,
    };

    expect(resolveMobileRouteAvailability(hubWithLocalDemoOnly, "demo", false)).toEqual({
      status: "available",
    });

    const missingRemote = resolveMobileRouteAvailability(hubWithLocalDemoOnly, "wsl::demo", false);
    expect(missingRemote.status).toBe("unavailable");
    if (missingRemote.status === "unavailable") {
      expect(missingRemote.reason).toBe("project_not_found");
      expect(missingRemote.description).toContain("wsl::demo");
    }

    const offlineRemote = resolveMobileRouteAvailability(hubWithLocalDemoOnly, "wsl::offline-repo", false);
    expect(offlineRemote.status).toBe("unavailable");
    if (offlineRemote.status === "unavailable") {
      expect(offlineRemote.reason).toBe("node_offline");
      expect(offlineRemote.description).toContain("Windows WSL");
    }

    const invalid = resolveMobileRouteAvailability(hubWithLocalDemoOnly, null, true);
    expect(invalid.status).toBe("unavailable");
    if (invalid.status === "unavailable") {
      expect(invalid.reason).toBe("invalid_route");
    }

    // `/?task=<id>` without `?project=` waits for hub load, is rejected in Hub mode,
    // and is allowed ONLY in single-project mode (`hubMode: false`).
    expect(resolveMobileRouteAvailability(undefined, null, false, "task-abc123")).toEqual({
      status: "loading",
    });

    const missingProjectInHub = resolveMobileRouteAvailability(
      hubWithLocalDemoOnly,
      null,
      false,
      "task-abc123",
    );
    expect(missingProjectInHub.status).toBe("unavailable");
    if (missingProjectInHub.status === "unavailable") {
      expect(missingProjectInHub.reason).toBe("invalid_route");
    }

    const singleProjectHub: HubStateResponse = {
      ...hubWithLocalDemoOnly,
      hubMode: false,
      activeProjectId: null,
      projects: [],
    };
    expect(resolveMobileRouteAvailability(singleProjectHub, null, false, "task-abc123")).toEqual({
      status: "available",
    });
  });
});
