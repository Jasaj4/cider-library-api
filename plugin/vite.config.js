import { defineConfig } from "vite";
import { stringify } from "yaml";
import config from "./src/plugin.config.js";

// Mirrors the build setup used by marketplace plugins (e.g.
// cider-song-playlist-manager) minus the Vue toolchain — this plugin has no UI.
export default defineConfig({
  plugins: [
    {
      name: "emit-plugin-yml",
      buildStart() {
        this.emitFile({
          fileName: "plugin.yml",
          type: "asset",
          source: stringify(config),
        });
      },
    },
  ],
  build: {
    outDir: "dist/",
    minify: "esbuild",
    lib: {
      entry: "src/main.js",
      fileName: "plugin",
      formats: ["es"],
    },
    target: ["es2020", "chrome108"],
  },
  define: {
    "process.env": JSON.stringify({ cider: "2" }),
    cplugin: {
      ce_prefix: config.ce_prefix,
      identifier: config.identifier,
    },
  },
});
