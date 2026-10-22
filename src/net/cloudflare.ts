/**
 * Recognize a Cloudflare bot-management challenge ("Just a moment…" interstitial).
 *
 * Sites behind Cloudflare answer an HTTP client they distrust (usually by the
 * reputation of its egress IP, e.g. a VPN or datacenter exit) with a 403 or 503
 * HTML challenge page that only a JavaScript-capable browser can pass. For an
 * API client that is not a request error: the query is fine, retrying from the
 * same address will not help, and the raw HTML snippet in a generic
 * "HTTP 403 (<!DOCTYPE html>…)" error tells the agent nothing. Callers use this
 * to turn it into a clear, actionable message.
 */

/** Statuses Cloudflare uses for challenge/block interstitials. */
const CHALLENGE_STATUSES = new Set([403, 429, 503]);

/** Body markers of the Cloudflare challenge/interstitial page. */
const CHALLENGE_BODY_MARKERS = [
  /<title>\s*just a moment/i,
  /\/cdn-cgi\/challenge-platform\//i,
  /window\._cf_chl_opt/i,
  /<title>\s*attention required!?\s*\|\s*cloudflare/i,
];

export interface ChallengeSignals {
  status: number;
  /** Response header lookup (`cf-mitigated`, `server`), when available. */
  header?: (name: string) => string | null | undefined;
  /** Leading part of the response body, when available. */
  bodyText?: string;
}

/** True when the response is a Cloudflare challenge/block page rather than an origin error. */
export function isCloudflareChallenge(signals: ChallengeSignals): boolean {
  if (!CHALLENGE_STATUSES.has(signals.status)) return false;
  const mitigated = signals.header?.("cf-mitigated");
  if (mitigated && mitigated.toLowerCase().includes("challenge")) return true;
  const body = signals.bodyText;
  if (!body) return false;
  return CHALLENGE_BODY_MARKERS.some((marker) => marker.test(body));
}

/**
 * Agent-facing explanation for a challenged `what` (default "request") to `service`. States that
 * the query is not at fault and that an immediate retry is pointless, so the
 * agent reports the outage instead of looping.
 */
export function cloudflareChallengeMessage(service: string, status: number, what = "request"): string {
  return (
    `${service} ${what} failed with HTTP ${status}: blocked by Cloudflare's bot challenge. ` +
    `${service} is refusing requests from this server's network address right now; ` +
    "the query itself is fine, and retrying (with any parameters) will not help until the block lifts. " +
    `Tell the user ${service} is unreachable from here at the moment and continue without it.`
  );
}
