/**
 * Lightweight, deduplicated operational alert webhook dispatcher.
 * Replaces stderr-only alerting for urgent VTXO expiry and oracle equivocation events
 * while keeping stderr fallback intact.
 */

export type OperationalAlert = {
  id: string;
  severity: "warning" | "critical";
  kind: string;
  source: string;
  network: string;
  message: string;
  occurredAt: number;
  details?: Record<string, unknown>;
};

export type AlertWebhook = {
  readonly enabled: boolean;
  send: (alert: OperationalAlert) => Promise<boolean>;
};

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function createAlertWebhook(opts: {
  url?: string | null;
  cooldownS?: number;
  now?: () => number;
  fetchFn?: typeof fetch;
}): AlertWebhook {
  const rawUrl = opts.url?.trim() || "";
  if (!rawUrl) {
    return { enabled: false, send: async () => false };
  }
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error("ALERT_WEBHOOK_URL must use https:// (or loopback http://)");
  }
  const cooldownS = Math.max(0, Math.floor(opts.cooldownS ?? 300));
  const nowSec = () => opts.now?.() ?? Math.floor(Date.now() / 1000);
  const fetchFn = opts.fetchFn ?? fetch;
  const lastSentById = new Map<string, number>();

  return {
    enabled: true,
    async send(alert: OperationalAlert): Promise<boolean> {
      const now = nowSec();
      const prev = lastSentById.get(alert.id);
      if (prev !== undefined && cooldownS > 0 && now - prev < cooldownS) {
        return false;
      }
      lastSentById.set(alert.id, now);
      if (lastSentById.size > 1_000) {
        const oldest = lastSentById.keys().next().value;
        if (oldest !== undefined) lastSentById.delete(oldest);
      }
      try {
        const res = await fetchFn(parsed.toString(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: `[${alert.severity.toUpperCase()}] [${alert.network}/${alert.source}] ${alert.message}`,
            alert,
          }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          console.error(`alert webhook HTTP ${res.status} for ${alert.id}`);
          return false;
        }
        return true;
      } catch (err) {
        console.error(`alert webhook failed (${alert.id}):`, err instanceof Error ? err.message : String(err));
        return false;
      }
    },
  };
}
