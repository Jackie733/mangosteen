import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QuickBarApp } from "./components/QuickBarApp.tsx";

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <QuickBarApp />
    </StrictMode>,
  );
}
