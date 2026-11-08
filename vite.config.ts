import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
export default defineConfig({
  base: "./",
  plugins: [react(), tailwind()],
  server: { strictPort: true },
  build: {
    rollupOptions: {
      input: { index: "index.html", sidepanel: "sidepanel.html", options: "options.html", offscreen: "offscreen.html" },
    },
  },
});
