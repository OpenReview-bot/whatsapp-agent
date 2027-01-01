import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import {viteSingleFile} from "vite-plugin-singlefile";
import { defineConfig } from "vite";

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? "./",
  plugins: [react(), tailwindcss(),viteSingleFile()],
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
