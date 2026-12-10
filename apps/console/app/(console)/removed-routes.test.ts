import { routeForPath } from "@tesserix/console-core";
import { describe, expect, it } from "vitest";
import { railFor } from "@/components/nav/sidebar";

describe("removed routes", () => {
  it.each(["/platform/billing", "/platform/secrets", "/platform/tools", "/kora", "/kora/foods"])(
    "%s resolves to no route and renders inside the platform rail",
    (path) => {
      expect(routeForPath(path)).toBeUndefined();
      expect(railFor(path)).toBe("platform");
    },
  );
});
