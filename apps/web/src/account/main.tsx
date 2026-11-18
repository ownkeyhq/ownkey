import "../shared/base.css";
import "./account.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { accentColors } from "../shared/color.ts";
import { App } from "./App.tsx";
import { listenToParent, readPage, reportHeight } from "./context.ts";

const page = readPage();
listenToParent(page.parentOrigin);

const accent = accentColors(page.brand.primary);
if (accent !== null) {
  document.documentElement.style.setProperty("--accent", accent.accent);
  document.documentElement.style.setProperty("--accent-text", accent.text);
}
if (page.embedded) document.documentElement.classList.add("embedded");
if (page.brand.name !== "") document.title = `${page.brand.name} account`;
if (page.parentOrigin !== null) reportHeight(page.parentOrigin);

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <App page={page} />
    </StrictMode>,
  );
}
