/**
 * Web inbox triage & sorting facade.
 * Re-exports the single UI-free implementation in `src/core/inbox_triage.ts`
 * so MobileShell Overview, DesktopShell Inbox, and `GET /api/hub/state?scope=local`
 * share identical triage and deterministic sorting with zero duplication.
 */
export {
  ATTENTION_PRIORITY,
  collectInboxTasks,
  compareInboxTaskItems,
  isAttentionStatus,
  type InboxElicitationInput,
  type InboxGeneralWorkspaceInput,
  type InboxLiveRunInput,
  type InboxProjectInput,
  type InboxSnapshot,
  type InboxSourceStateInput,
  type InboxTaskItem,
} from "../../core/inbox_triage.ts";
