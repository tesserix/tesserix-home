import { notFound } from "next/navigation";

// Otto was shut down 2026-12-03 (tesserix-k8s cost plan, Step 2), so this
// page has nothing to show. The previous implementation is in git history.
export default function SupportAnalyticsPage() {
  notFound();
}
