"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { isResearchPath } from "@tesserix/questionnaires";

import { initPostHog } from "@/lib/posthog";

interface AnalyticsConfig {
  posthogKey: string | null;
  posthogHost: string | null;
}

// PostHog Cloud (EU). The pages are prerendered at build time, so the key the
// Helm chart injects into the pod has to be read from the route handler at
// runtime. No key means no-op.
export function Analytics() {
  const pathname=usePathname();
  const [config, setConfig] = useState<AnalyticsConfig | null>(null);

  useEffect(() => {
    if (isResearchPath(pathname)) return;
    let cancelled = false;
    fetch("/api/analytics-config")
      .then((response) => (response.ok ? response.json() : null))
      .then((loaded) => {
        if (!cancelled) setConfig(loaded);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  // Research (questionnaire) pages stay out of analytics.
  useEffect(() => {
    if (isResearchPath(pathname)) return;
    if (config?.posthogKey && config.posthogHost) {
      initPostHog(config.posthogKey, config.posthogHost, "company");
    }
  }, [config, pathname]);

  return null;
}
