import { build } from "esbuild";

await build({
  entryPoints: ["src/web/main.ts"],
  bundle: true,
  outfile: "public/app.js",
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: true,
  logLevel: "warning",
});
