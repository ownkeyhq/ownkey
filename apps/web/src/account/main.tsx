import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "../shared/base.css";
import "./account.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { accentColors } from "../shared/color.ts";
import { startTelemetry } from "../shared/telemetry.ts";
import { App } from "./App.tsx";
import { listenToParent, readPage, reportHeight, reportReady } from "./context.ts";

const renderErrorOptions = startTelemetry("buyer_account");
const page = readPage();
listenToParent(page);

const accent = accentColors(page.brand.primary);
if (accent !== null) {
  const { style } = document.documentElement;
  style.setProperty("--brand-accent", accent.accent);
  style.setProperty("--brand-accent-fg", accent.text);
  if (accent.dark) {
    style.setProperty("--brand-dark-accent", accent.accent);
    style.setProperty("--brand-dark-accent-fg", accent.text);
  }
}
if (page.embedded) document.documentElement.classList.add("embedded");
if (page.brand.name !== "") document.title = `${page.brand.name} account`;
if (page.parentOrigin !== null) {
  reportHeight(page.parentOrigin);
  reportReady(page.parentOrigin);
}

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root, renderErrorOptions).render(
    <StrictMode>
      <App page={page} />
    </StrictMode>,
  );
}
