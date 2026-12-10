import { join } from "node:path";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

// Unit tests (Vitest) are separate from the Playwright E2E suite in tests/.
// We pick up co-located *.test.ts under lib/, app/ and scripts/ (e.g. route
// handler tests, one-shot migration scripts) so Playwright's tests/*.spec.ts
// are never run by Vitest.
export default defineConfig({
  plugins: [tsconfigPaths()],
  // The workspace package's source, not its gitignored dist (see apps/console/vitest.config.ts).
  resolve: {
    alias: {
      "@tesserix/aws-runtime/ssm-env": join(import.meta.dirname, "../../packages/aws-runtime/src/ssm-env.ts"),
      "@tesserix/aws-runtime/sigv4": join(import.meta.dirname, "../../packages/aws-runtime/src/sigv4.ts"),
    },
  },
  test: {
    environment: "node",
    include: [
      "lib/**/*.test.ts",
      "app/**/*.test.ts",
      "scripts/**/*.test.ts",
      "next.config.test.ts",
      "middleware.test.ts",
      // Render tests; each opts into jsdom with a `@vitest-environment` comment.
      "components/**/*.test.tsx",
    ],
    exclude: ["node_modules", ".next", "tests"],
  },
});
