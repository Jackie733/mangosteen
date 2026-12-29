import { StrictMode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "../web/components/ui/toast.tsx";
import { TooltipProvider } from "../web/components/ui/tooltip.tsx";
import { queryClient } from "../web/queries.ts";
import { DesktopMainApp } from "./components/DesktopMainApp.tsx";

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delay={300}>
          <ToastProvider position="bottom-right">
            <DesktopMainApp />
          </ToastProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
