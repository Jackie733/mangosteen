import { createContext, useContext } from "react";
import type { PromoteTaskResponse } from "../../api.ts";

export interface DesktopComposerProjectOption {
  profileId: string;
  profileName: string;
  runtimeId: string | null;
  projectId: string;
  projectName: string;
  isGeneral: boolean;
  online: boolean;
  root?: string;
  isGitRepo?: boolean;
}

export interface DesktopComposerDeviceOption {
  profileId: string;
  profileName: string;
  runtimeId: string | null;
  online: boolean;
}

export interface DesktopPromoteTaskInput {
  sourceTaskId: string;
  targetProfileId: string;
  targetProjectId: string;
  targetProjectName: string;
  title?: string;
  useWorktree?: boolean;
  closeSource?: boolean;
  initialPrompt?: string;
}

export interface DesktopPromoteTaskResult extends PromoteTaskResponse {
  targetProfileId: string;
  targetProfileName: string;
}

export interface DesktopComposerContextValue {
  activeProfileId: string | null;
  activeProfileName: string | null;
  defaultGeneralProfileId: string | null;
  devices: DesktopComposerDeviceOption[];
  projects: DesktopComposerProjectOption[];
  onSelectTarget: (profileId: string, projectId: string, preserveDraftText?: string) => void;
  onAddProjectForDevice: (profileId: string) => void;
  onPromoteTask?: (input: DesktopPromoteTaskInput) => Promise<DesktopPromoteTaskResult>;
  onOpenCrossDeviceTask?: (target: {
    profileId: string;
    projectId: string;
    taskId: string;
    preserveDraftText?: string;
    bypassUnsavedGuard?: boolean;
  }) => void;
}

export const DesktopComposerContext = createContext<DesktopComposerContextValue | null>(null);

export function useDesktopComposerContext(): DesktopComposerContextValue | null {
  return useContext(DesktopComposerContext);
}
