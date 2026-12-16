import { relative, resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";

const outdir = resolve(Bun.argv[2] ?? "dist");
const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "index.html")],
  outdir,
  target: "browser",
  minify: true,
  splitting: true,
  drop: ["debugger"],
  env: "disable",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [tailwind],
});
if (!result.success)
  throw new AggregateError(result.logs, "Dashboard build failed");

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
const jsBytes = result.outputs
  .filter((o) => o.path.endsWith(".js"))
  .reduce((sum, o) => sum + o.size, 0);
const cssBytes = result.outputs
  .filter((o) => o.path.endsWith(".css"))
  .reduce((sum, o) => sum + o.size, 0);
const totalBytes = result.outputs.reduce((sum, o) => sum + o.size, 0);
console.log(
  `Built ${result.outputs.length} dashboard assets to ${relative(process.cwd(), outdir) || "."}: ` +
    `total ${kb(totalBytes)} (JS ${kb(jsBytes)}, CSS ${kb(cssBytes)})`,
);
