export type AutomationSchedule =
  | { kind: "manual" }
  | { kind: "weekdays" | "daily"; time: string; timeZone: string }
  | { kind: "interval"; hours: number };

export type AutomationAction =
  | { kind: "digest" | "changes"; repos: string[] }
  | { kind: "ask"; projectId: string; taskId: string; question: string };

export interface AutomationInput {
  name: string;
  schedule: AutomationSchedule;
  action: AutomationAction;
  enabled: boolean;
  notify: boolean;
  /** Write-only Gitee personal token. Omit on edit to retain the saved credential. */
  token?: string;
}

export interface AutomationItem {
  title: string;
  url: string;
  group: "需求" | "Bug";
  detail: string;
}

export interface AutomationReport {
  summary: string;
  items?: AutomationItem[];
  text?: string;
}

export interface AutomationRun extends AutomationReport {
  at: number;
  trigger: "manual" | "scheduled";
  status: "success" | "failed" | "skipped";
}

export interface AutomationRule extends Omit<AutomationInput, "token"> {
  id: string;
  nextAt: number | null;
  running: boolean;
  lastRun: AutomationRun | null;
  attention: string | null;
  notice: { at: number; body: string } | null;
}

export interface AutomationSeed {
  profileId: string;
  projectId: string;
  taskId: string;
  question: string;
}
