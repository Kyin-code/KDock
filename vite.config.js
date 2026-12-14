import { defineConfig } from "vite";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

export default defineConfig({
  clearScreen: false,
  plugins: [{
    name: "search-navigation-icons",
    transformIndexHtml(html) {
      if (!html.includes("<!-- search-icons -->")) return;
      const main = readFileSync(resolve(__dirname, "index.html"), "utf8");
      const sprite = main.match(/<svg class="nav-sprite"[\s\S]*?<\/svg>/);
      if (!sprite) throw new Error("Missing navigation icons");
      return html.replace("<!-- search-icons -->", sprite[0]);
    },
  }],
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    // 别去监视 Rust 那边：cargo 写 target/ 时会锁住 .dll/.pdb，
    // Vite 的 watcher 一碰就 EBUSY 崩掉（顺带还会因为 target 抖动疯狂整页重载）
    watch: { ignored: ["**/target/**", "**/src-tauri/**"] },
  },
  build: {
    target: "es2021",
    outDir: "dist",
    emptyOutDir: true,
    manifest: true,
    // 启动画面是第二个页面，得让 Vite 一起产出 dist/splash.html
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        splash: resolve(__dirname, "splash.html"),
        search: resolve(__dirname, "search.html"),
      },
      output: {
        manualChunks(id) {
          // Keep the translation runtime cacheable independently from the
          // frequently changing application code.
          if (id.includes("/node_modules/i18next/")) return "vendor-i18n";
          if (id.includes("/node_modules/@tauri-apps/")) return "vendor-tauri";
          if (id.includes("/src/locales/")) return "locale-en";
        },
      },
    },
  },
});
