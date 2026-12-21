export type DeliveryOutcome =
  | { kind: 'success' }
  | { kind: 'bad_data' }
  | { kind: 'gone' }
  | { kind: 'retry'; overloaded: boolean; retryAfterMs: number | null };

export type DeliveryResponse =
  | { kind: 'response'; status: number; retryAfter: string | null }
  | { kind: 'timeout' }
  | { kind: 'network_error' };

const badDataStatuses = new Set([400, 413, 415, 422]);

export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const date = /[A-Za-z]/.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

export function classify(response: DeliveryResponse, nowMs: number): DeliveryOutcome {
  if (response.kind !== 'response') {
    return { kind: 'retry', overloaded: false, retryAfterMs: null };
  }
  const { status } = response;
  if (status >= 200 && status < 300) {
    return { kind: 'success' };
  }
  if (badDataStatuses.has(status)) {
    return { kind: 'bad_data' };
  }
  if (status === 410) {
    return { kind: 'gone' };
  }
  return {
    kind: 'retry',
    overloaded: status === 429,
    retryAfterMs:
      status === 429 || status === 503 ? parseRetryAfter(response.retryAfter, nowMs) : null,
  };
}
