import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DesktopMainApp } from "./components/DesktopMainApp.tsx";

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <DesktopMainApp />
    </StrictMode>,
  );
}
