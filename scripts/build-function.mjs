// Bundles one Azure Functions service into a self-contained deployment folder.
//   node scripts/build-function.mjs services/catalogue
// Output: <service>/deploy/{host.json, package.json, dist/index.js}
// Bundling (esbuild) means the deployment needs no node_modules and the shared
// workspace package is inlined - small, fast, reproducible deployments.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? ".");
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const out = join(dir, "deploy");

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist"), { recursive: true });

await build({
  entryPoints: [join(dir, "src/index.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: join(out, "dist/index.js"),
  sourcemap: true,
  minify: false,
  logLevel: "info",
  // provided by the Azure Functions Node.js worker at runtime
  external: ["@azure/functions-core"],
  // stamp the commit SHA into the build so /api/health shows exactly what is deployed
  define: { "process.env.APP_VERSION": JSON.stringify(process.env.GITHUB_SHA?.slice(0, 7) ?? "local") },
});

cpSync(join(dir, "host.json"), join(out, "host.json"));
writeFileSync(
  join(out, "package.json"),
  JSON.stringify({ name: pkg.name, version: pkg.version, main: "dist/index.js" }, null, 2),
);
console.log(`Built ${pkg.name} -> ${out}`);
