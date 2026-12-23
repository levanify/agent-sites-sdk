/** Bundles everything into dist/cli.js, so the published package has no dependencies. */
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

await build({
  entryPoints: [path("src/cli.ts")],
  outfile: path(process.argv[2] ?? "dist/cli.js"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "warning",
});
