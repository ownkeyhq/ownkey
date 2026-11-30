import "./styles.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { startTelemetry } from "../shared/telemetry.ts";
import { TooltipProvider } from "./kit/tooltip.tsx";
import { queryClient } from "./query.ts";
import { router } from "./router.tsx";
import { startTheme } from "./theme.ts";

const renderErrorOptions = startTelemetry("dashboard");
startTheme();

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root, renderErrorOptions).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
