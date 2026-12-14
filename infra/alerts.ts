/** Structured operational alert emitted by oracle and renewal services. */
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

export type AlertSink = (alert: OperationalAlert) => void | Promise<void>;
