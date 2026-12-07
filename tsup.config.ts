/** Defines the Node.js build output for the deployable lab agent. */
import { defineConfig } from "tsup";

// The lab agent as one file with everything it needs: ./install.sh builds it in the checkout and puts
// only this file in the node's release folder (/opt/academy-lab/releases/<commit>), where node runs it
// without the checkout or its packages.
export default defineConfig({
  entry: { "lab-agent": "src/agent/main.ts" },
  outDir: "dist",
  format: ["esm"],
  outExtension: () => ({ js: ".mjs" }),
  target: "node26",
  platform: "node",
  clean: true,
  sourcemap: false,
  noExternal: [/.*/],
  // ws loads these when they are installed, and works without them.
  external: ["bufferutil", "utf-8-validate"],
  // Bundled CommonJS packages require node's own modules.
  banner: {
    js: "import { createRequire as __agentRequire } from 'node:module'; const require = __agentRequire(import.meta.url);",
  },
});
