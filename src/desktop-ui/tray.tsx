import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TrayApp } from "./components/TrayApp.tsx";

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <TrayApp />
    </StrictMode>,
  );
}
