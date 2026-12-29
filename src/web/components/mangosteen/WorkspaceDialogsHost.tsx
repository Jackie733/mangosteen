import { GlobalSearchDialog } from "./GlobalSearchDialog.tsx";
import { GlobalSettingsModal } from "./GlobalSettingsModal.tsx";
import { AddProjectModal, ProjectSettingsModal } from "./Modals.tsx";

export default function WorkspaceDialogsHost({
  hideGlobalSettings = false,
}: {
  hideGlobalSettings?: boolean;
} = {}) {
  return (
    <>
      <AddProjectModal />
      <GlobalSearchDialog />
      {!hideGlobalSettings && <GlobalSettingsModal />}
      <ProjectSettingsModal />
    </>
  );
}
