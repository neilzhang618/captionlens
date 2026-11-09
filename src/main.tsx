import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { readReadingTheme } from "./lib/useReadingTheme";
import "./style.css";
// Resolve the saved theme before mounting any visible sidebar or preview UI.
void readReadingTheme().catch(() => "light" as const).then(initialTheme => {
  document.documentElement.setAttribute("data-captionlens-theme", initialTheme);
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App initialTheme={initialTheme} />
    </React.StrictMode>,
  );
});
