"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { isResearchPath } from "@tesserix/questionnaires";
import { OpenPanelComponent } from "@openpanel/nextjs";

import { initPostHog } from "@/lib/posthog";

interface AnalyticsConfig {
  clientId: string | null;
  apiUrl: string | null;
  scriptUrl: string | null;
  posthogKey: string | null;
  posthogHost: string | null;
}

// Self-hosted OpenPanel at analytics.tesserix.app, with PostHog Cloud (EU)
// running alongside while it takes over. The pages are prerendered at
// build time, so the config the Helm chart injects into the pod has to be read
// from the route handler at runtime. No client ID means no-op.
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

  // Research (questionnaire) pages stay out of analytics, as with OpenPanel.
  useEffect(() => {
    if (isResearchPath(pathname)) return;
    if (config?.posthogKey && config.posthogHost) {
      initPostHog(config.posthogKey, config.posthogHost, "company");
    }
  }, [config, pathname]);

  if (isResearchPath(pathname) || !config?.clientId) {
    return null;
  }

  return (
    <OpenPanelComponent
      clientId={config.clientId}
      apiUrl={config.apiUrl ?? undefined}
      scriptUrl={config.scriptUrl ?? undefined}
      trackScreenViews
      trackOutgoingLinks
      trackAttributes
    />
  );
}
