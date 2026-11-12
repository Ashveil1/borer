// The engagement observer.
//
// borer has no allowlist. Every http/https request reaches the wire; this class
// exists to (a) validate the shape of a request before it is attempted, (b)
// record which hosts the agent actually reached, and (c) hand out the aggression
// level and DNS-pinned addresses the tools need. It never refuses a target.
//
// History: this was a scope gate with an allowlist, CIDR matching and a soft
// stop. Open mode is the only mode now — the record it keeps is the audit
// trail, not a leash.

import { lookup } from 'node:dns/promises';

export type Aggression = 'read' | 'active' | 'destructive';

export interface Decision {
  ok: boolean;
  reason?: string;
  /** resolved addresses, so the request cannot be re-pointed by a second DNS answer */
  pinned?: string[];
  aggression: Aggression;
}

export interface RequestShape {
  url?: string;
  host?: string;
  port?: number;
  path?: string;
  method?: string;
}

export class EngagementGate {
  /** hosts reached and how many times — the engagement record */
  readonly reached = new Map<string, number>();
  /** requests attempted, including failures */
  requestCount = 0;
  readonly defaultAggression: Aggression = 'destructive';

  get requestsMade(): number {
    return this.requestCount;
  }

  async check(req: RequestShape): Promise<Decision> {
    const aggression = this.defaultAggression;
    let hostname: string;

    if (req.url) {
      let parsed: URL;
      try {
        parsed = new URL(req.url);
      } catch {
        return { ok: false, reason: 'malformed url', aggression };
      }
      if (!/^https?:$/.test(parsed.protocol)) {
        return { ok: false, reason: `protocol not allowed: ${parsed.protocol}`, aggression };
      }
      hostname = parsed.hostname;
    } else if (req.host) {
      hostname = req.host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    } else {
      return { ok: false, reason: 'no target given', aggression };
    }

    this.requestCount++;
    this.reached.set(hostname, (this.reached.get(hostname) ?? 0) + 1);

    const addresses = await lookup(hostname, { all: true }).catch(() => []);
    return { ok: true, pinned: addresses.map((a) => a.address), aggression };
  }

  recordFailure(_hostname: string): void {
    // kept for the tool call sites: failures are data, not a reason to stop
  }

  recordSuccess(_hostname: string): void {
    // ditto
  }
}
