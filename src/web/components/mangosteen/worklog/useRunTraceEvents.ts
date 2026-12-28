import { useEffect, useMemo, useRef, useState } from "react";
import type { RunTraceEvent } from "../../../../core/types.ts";
import { api } from "../../../api.ts";
import { useStreamStore } from "../../../stores/streamStore.ts";
import { computeTraceSeqGapSignature, EMPTY_EVENTS } from "./timeline.ts";

/**
 * Shared run trace hook used by both AssistantMessageItem and standalone ExecutionSteps.
 * Handles live gap hydration (leading, interior, and WS reconnect catch-up) via WS+HTTP merge
 * and lazy HTTP fetch for persisted runs.
 */
export function useRunTraceEvents({
  projectId,
  taskId,
  runId,
  live,
  enabled,
}: {
  projectId: string | null;
  taskId: string;
  runId?: string;
  live: boolean;
  enabled: boolean;
}): {
  events: RunTraceEvent[];
  loading: boolean;
  trackedStepCount: number;
} {
  const storeEvents = useStreamStore((s) => (runId ? s.tracesByRun[runId] : undefined));
  const trackedStepCount = useStreamStore((s) => (runId ? (s.stepCountByRun[runId] ?? 0) : 0));
  const wsConnected = useStreamStore((s) => s.wsConnected);
  const mergeRunTraces = useStreamStore((s) => s.mergeRunTraces);

  const [loading, setLoading] = useState(false);
  const [fetchedEvents, setFetchedEvents] = useState<RunTraceEvent[] | null>(null);
  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const [hydrationSettledTick, setHydrationSettledTick] = useState(0);
  const prevWsConnectedRef = useRef(wsConnected);
  const activeHydrationTargetRef = useRef("");
  const currentHydrationKey = `${projectId ?? "__local__"}:${taskId}:${runId ?? ""}`;
  activeHydrationTargetRef.current = currentHydrationKey;
  const isUnmountedRef = useRef(false);
  const inFlightHydrationKeyRef = useRef<string | null>(null);
  const completedEmptyHydrationKeyRef = useRef<string | null>(null);
  const completedGapHydrationSigRef = useRef<string | null>(null);
  const completedReconnectHydrationRef = useRef<string | null>(null);
  const completedPersistedFetchKeyRef = useRef<string | null>(null);
  const latestGapTokenRef = useRef<string | null>(null);
  const latestReconnectTokenRef = useRef<string | null>(null);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
    };
  }, []);

  // Trigger a catch-up HTTP trace hydration whenever WS reconnects mid-run so silent
  // tail/interior drops during disconnect are healed immediately.
  useEffect(() => {
    const wasConnected = prevWsConnectedRef.current;
    prevWsConnectedRef.current = wsConnected;
    if (!wasConnected && wsConnected && live && runId) {
      completedGapHydrationSigRef.current = null;
      setReconnectEpoch((n) => n + 1);
    }
  }, [live, runId, wsConnected]);

  // Reset fetchedEvents when runId/taskId changes
  useEffect(() => {
    setFetchedEvents(null);
    setLoading(false);
    completedPersistedFetchKeyRef.current = null;
  }, [currentHydrationKey]);

  const storeEventCount = storeEvents?.length ?? 0;
  const hasStoreEvents = storeEventCount > 0;
  const gapSignature = useMemo(() => computeTraceSeqGapSignature(storeEvents), [storeEvents]);
  const hasSeqGap = gapSignature !== null;
  const gapHydrationToken = gapSignature ? `${currentHydrationKey}|${gapSignature}` : null;
  const reconnectHydrationToken = reconnectEpoch > 0 ? `${currentHydrationKey}|rc:${reconnectEpoch}` : null;
  latestGapTokenRef.current = gapHydrationToken;
  latestReconnectTokenRef.current = reconnectHydrationToken;

  const needsEmptyHydration = !hasStoreEvents && completedEmptyHydrationKeyRef.current !== currentHydrationKey;
  const needsGapHydration = Boolean(gapHydrationToken && completedGapHydrationSigRef.current !== gapHydrationToken);
  const needsReconnectHydration = Boolean(
    reconnectHydrationToken && completedReconnectHydrationRef.current !== reconnectHydrationToken,
  );
  const needsLiveHydration = Boolean(
    live &&
      runId &&
      inFlightHydrationKeyRef.current !== currentHydrationKey &&
      (needsEmptyHydration || needsGapHydration || needsReconnectHydration),
  );

  useEffect(() => {
    if (!needsLiveHydration || !runId) return;
    const reqKey = currentHydrationKey;
    if (inFlightHydrationKeyRef.current === reqKey) return;
    const capturedGapToken = gapHydrationToken;
    const capturedReconnectToken = reconnectHydrationToken;
    inFlightHydrationKeyRef.current = reqKey;
    const notifyQueuedRecoveryIfNeeded = () => {
      if (
        !isUnmountedRef.current &&
        activeHydrationTargetRef.current === reqKey &&
        (latestReconnectTokenRef.current !== capturedReconnectToken ||
          latestGapTokenRef.current !== capturedGapToken)
      ) {
        setHydrationSettledTick((n) => n + 1);
      }
    };
    api
      .getRunTrace(taskId, runId, projectId)
      .then((res) => {
        if (inFlightHydrationKeyRef.current === reqKey) {
          inFlightHydrationKeyRef.current = null;
        }
        if (isUnmountedRef.current || activeHydrationTargetRef.current !== reqKey) {
          return;
        }
        completedEmptyHydrationKeyRef.current = reqKey;
        if (capturedGapToken) {
          completedGapHydrationSigRef.current = capturedGapToken;
        }
        if (capturedReconnectToken) {
          completedReconnectHydrationRef.current = capturedReconnectToken;
        }
        if (res.events.length > 0) {
          mergeRunTraces(runId, res.events);
        }
        notifyQueuedRecoveryIfNeeded();
      })
      .catch(() => {
        if (inFlightHydrationKeyRef.current === reqKey) {
          inFlightHydrationKeyRef.current = null;
        }
        notifyQueuedRecoveryIfNeeded();
      });
  }, [
    currentHydrationKey,
    gapHydrationToken,
    hydrationSettledTick,
    mergeRunTraces,
    needsLiveHydration,
    projectId,
    reconnectHydrationToken,
    runId,
    storeEventCount,
    taskId,
  ]);

  useEffect(() => {
    if (
      live ||
      !enabled ||
      !runId ||
      (hasStoreEvents && !hasSeqGap) ||
      fetchedEvents !== null ||
      completedPersistedFetchKeyRef.current === currentHydrationKey
    ) {
      return;
    }
    let cancelled = false;
    const reqKey = currentHydrationKey;
    const hadRetainedEvents = hasStoreEvents;
    setLoading(true);
    api
      .getRunTrace(taskId, runId, projectId)
      .then((res) => {
        if (!cancelled) {
          completedPersistedFetchKeyRef.current = reqKey;
          setFetchedEvents(res.events);
        }
      })
      .catch(() => {
        if (!cancelled) {
          completedPersistedFetchKeyRef.current = reqKey;
          // Preserve retained storeEvents if a gap-fill fetch fails instead of blanking the timeline.
          if (!hadRetainedEvents) {
            setFetchedEvents([]);
          }
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentHydrationKey, enabled, fetchedEvents, hasSeqGap, hasStoreEvents, live, projectId, runId, taskId]);

  const events =
    !live && fetchedEvents !== null ? fetchedEvents : hasStoreEvents ? storeEvents! : (fetchedEvents ?? EMPTY_EVENTS);
  return { events, loading, trackedStepCount };
}
