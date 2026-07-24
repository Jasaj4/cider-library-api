/**
 * Plugin configuration for Cider Library API.
 * Mirrors the manifest shape used by marketplace plugins (plugin.yml is
 * generated from this object at build time).
 */
export default {
  ce_prefix: "cider-library-api",
  identifier: "jasaj4.cider-library-api",
  name: "Cider Library API",
  description:
    "Local WebSocket bridge exposing Apple Music playlist / library / search operations for automation (AI agents, CLIs). Connects out to ws://127.0.0.1:10800/plugin. Requires Cider 4.",
  version: "0.2.0",
  author: "Jasaj4",
  repo: "https://github.com/Jasaj4/cider-library-api",
  pluginKitVersion: "0.0.13",
  entry: {
    "plugin.js": {
      type: "main",
    },
  },
};
