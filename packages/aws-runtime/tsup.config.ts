import { defineConfig } from "tsup";

// Two entries, not one barrel: ssm-env runs in the site's edge middleware, which must not pull
// in sigv4's Node-only dependencies.
export default defineConfig({
  entry: ["src/ssm-env.ts", "src/sigv4.ts"],
  format: ["cjs", "esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: false,
  minify: false,
});
