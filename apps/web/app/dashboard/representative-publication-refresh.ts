import { knowledgePollDelay } from "./knowledge-poll-delay";
import type { RepresentativeOperationsSnapshot } from "@delegate/web-data";

export type PublicationError = { code?: string; message: string };

export function currentPublicationError(error: PublicationError | null, next: RepresentativeOperationsSnapshot) {
  return error?.code === "knowledge_not_ready" && !next.knowledgeBlockers?.length ? null : error;
}

export function needsPublicationRefresh(snapshot: RepresentativeOperationsSnapshot | null, unverified = false) {
  return Boolean(snapshot && !snapshot.representative.id.startsWith("demo-") && (
    unverified || snapshot.knowledgeBlockers?.some(item => item.reason === "processing") ||
    snapshot.publicIndex?.status === "preparing" ||
    // All public projections can be readable before the active sync job settles.
    snapshot.versions.some(({ active, syncStatus }) => active &&
      (syncStatus === "queued" || syncStatus === "running" || syncStatus === "pending"))
  ));
}

// Readiness changes are user-visible. Keep the steady wait bounded so a
// successful provider receipt cannot sit behind a long polling interval.
const interval = 1_000;
const retryInterval = 20_000;

/** One shared read slot. Explicit refresh supersedes both a timer and an in-flight read. */
export function createPublicationReader(
  slug: string,
  onSnapshot: (snapshot: RepresentativeOperationsSnapshot) => void,
  onFailure: (failed: boolean) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let watching = false;
  // Preserve the delay if a forced read fails while polling is paused for publication.
  let reads = 0;
  let delay = knowledgePollDelay(reads, interval);

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    request?.abort();
    request = undefined;
  }

  function schedule() {
    if (!watching || document.hidden || request || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (watching && !document.hidden) void refresh();
    }, delay);
  }

  async function refresh() {
    cancel();
    const current = new AbortController();
    request = current;
    try {
      const response = await fetch(`/api/dashboard/representatives/${encodeURIComponent(slug)}/versions`, {
        method: "GET", cache: "no-store", signal: current.signal,
      });
      if (!response.ok) throw new Error();
      const next: RepresentativeOperationsSnapshot = await response.json();
      if (request !== current) return;
      if (next?.representative?.slug !== slug || !Array.isArray(next.readiness)) throw new Error();
      if (!needsPublicationRefresh(next)) {
        watching = false;
        reads = 0;
      } else {
        reads++;
      }
      delay = knowledgePollDelay(reads, interval);
      onSnapshot(next);
      onFailure(false);
    } catch {
      if (request !== current) return;
      delay = retryInterval;
      onFailure(true);
    } finally {
      if (request === current) {
        request = undefined;
        schedule();
      }
    }
  }

  function watch() {
    watching = true;
    const resume = () => {
      if (delay !== retryInterval) delay = knowledgePollDelay(reads = 0, interval);
      schedule();
    };
    const visibility = () => document.hidden ? cancel() : resume();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", cancel);
    window.addEventListener("pageshow", resume);
    schedule();
    return () => {
      watching = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("pageshow", resume);
      cancel();
    };
  }

  return { watch, cancel, refresh };
}
