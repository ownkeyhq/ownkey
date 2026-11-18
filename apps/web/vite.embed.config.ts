import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: "../../packages/embed/src/embed.ts",
      formats: ["iife"],
      name: "OwnkeyEmbed",
      fileName: () => "embed.js",
    },
  },
});
