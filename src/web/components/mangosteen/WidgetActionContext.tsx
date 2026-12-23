import { createContext, useContext } from "react";

export interface WidgetActionHandlers {
  fillComposer: (
    text: string,
    opts?: {
      mode?: "append" | "replace";
      toast?: string;
    },
  ) => void;
  openScratchFile?: (relPath: string) => void;
  openFile?: (path: string, line?: number) => void;
}

const WidgetActionContext = createContext<WidgetActionHandlers | null>(null);

export const WidgetActionProvider = WidgetActionContext.Provider;

export function useWidgetActions(): WidgetActionHandlers | null {
  return useContext(WidgetActionContext);
}
