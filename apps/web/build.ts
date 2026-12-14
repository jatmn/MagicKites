import { resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";

const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "index.html")],
  outdir: resolve(Bun.argv[2] ?? "dist"),
  target: "browser",
  minify: true,
  splitting: true,
  env: "disable",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [tailwind],
});
if (!result.success) throw new AggregateError(result.logs, "Dashboard build failed");
