import { createContext, useContext } from "react";
import type { ParsedFileLink } from "../../lib/markdownLinks.ts";

export type FileLinkHandler = (link: ParsedFileLink) => void;

const FileLinkContext = createContext<FileLinkHandler | null>(null);

export const FileLinkProvider = FileLinkContext.Provider;

export function useFileLinkHandler(): FileLinkHandler | null {
  return useContext(FileLinkContext);
}
