import { GlobalSearchDialog } from "./GlobalSearchDialog.tsx";
import { GlobalSettingsModal } from "./GlobalSettingsModal.tsx";
import { AddProjectModal, ProjectSettingsModal } from "./Modals.tsx";

export default function WorkspaceDialogsHost() {
  return (
    <>
      <AddProjectModal />
      <GlobalSearchDialog />
      <GlobalSettingsModal />
      <ProjectSettingsModal />
    </>
  );
}
