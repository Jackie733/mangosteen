import { createContext, useContext } from "react";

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

export interface DesktopComposerContextValue {
  activeProfileId: string | null;
  activeProfileName: string | null;
  devices: DesktopComposerDeviceOption[];
  projects: DesktopComposerProjectOption[];
  onSelectTarget: (profileId: string, projectId: string, preserveDraftText?: string) => void;
  onAddProjectForDevice: (profileId: string) => void;
}

export const DesktopComposerContext = createContext<DesktopComposerContextValue | null>(null);

export function useDesktopComposerContext(): DesktopComposerContextValue | null {
  return useContext(DesktopComposerContext);
}
