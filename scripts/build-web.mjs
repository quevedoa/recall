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
  // Stamped into the navigation log (src/web/debug.ts), to tell which build a phone is really running.
  define: { __BUILD__: JSON.stringify(new Date().toISOString().slice(0, 16)) },
});
