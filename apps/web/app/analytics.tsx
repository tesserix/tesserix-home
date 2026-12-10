"use client";

import { useEffect, useState } from "react";

import { initPostHog } from "@/lib/posthog";

interface AnalyticsConfig {
  posthogKey: string | null;
  posthogHost: string | null;
}

// PostHog Cloud (EU). The pages are prerendered at build time, so the key the
// Helm chart injects into the pod has to be read from the route handler at
// runtime. No key means no-op.
export function Analytics() {
  const [config, setConfig] = useState<AnalyticsConfig | null>(null);

  useEffect(() => {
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
  }, []);

  useEffect(() => {
    if (config?.posthogKey && config.posthogHost) {
      initPostHog(config.posthogKey, config.posthogHost, "company");
    }
  }, [config]);

  return null;
}
