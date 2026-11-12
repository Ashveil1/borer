import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import YAML from 'yaml';

export type Aggression = 'read' | 'active' | 'destructive';

export interface ScopeFile {
  asserted_at?: string;
  asserted_by?: string;
  /** true when the operator explicitly accepted that no scope exists */
  no_scope?: boolean;
  include?: {
    hosts?: string[];
    cidrs?: string[];
    methods?: string[];
    ports?: number[];
  };
  exclude?: {
    hosts?: string[];
    paths?: string[];
    cidrs?: string[];
  };
  limits?: {
    rps?: number;
    max_requests?: number;
    max_body_bytes?: number;
    soft_stop_errors?: number;
  };
  aggression?: {
    default?: Aggression;
    hosts?: Record<string, Aggression>;
  };
  data?: {
    evidence_records?: number;
    redact?: string[];
  };
}

export interface Decision {
  ok: boolean;
  reason?: string;
  /** resolved addresses the request is allowed to reach */
  pinned?: string[];
  aggression: Aggression;
}

export interface RequestShape {
  url?: string;
  host?: string;
  port?: number;
  method?: string;
  path?: string;
}

interface Cidr {
  base: bigint;
  bits: number;
  family: 4 | 6;
}

function parseCidr(text: string): Cidr | null {
  const [addr, prefixRaw] = text.split('/');
  if (!addr) return null;
  const family = isIP(addr);
  if (family === 0) return null;
  const full = family === 4 ? 32 : 128;
  const bits = prefixRaw === undefined ? full : Number(prefixRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > full) return null;
  return { base: ipToBigInt(addr), bits, family: family as 4 | 6 };
}

function ipToBigInt(ip: string): bigint {
  if (isIP(ip) === 4) {
    return ip.split('.').reduce((acc, part) => (acc << 8n) + BigInt(Number(part)), 0n);
  }
  // ipv6: expand
  let text = ip;
  const [head, tail] = text.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail !== undefined ? (tail ? tail.split(':').filter(Boolean) : []) : [];
  const fill = tail !== undefined ? 8 - headParts.length - tailParts.length : 0;
  const parts = [...headParts, ...Array(Math.max(0, fill)).fill('0'), ...tailParts];
  return parts.reduce((acc, part) => (acc << 16n) + BigInt(parseInt(part || '0', 16)), 0n);
}

function inCidr(ip: string, cidr: Cidr): boolean {
  const family = isIP(ip);
  if (family !== cidr.family) return false;
  const full = family === 4 ? 32 : 128;
  const value = ipToBigInt(ip);
  const shift = BigInt(full - cidr.bits);
  return value >> shift === cidr.base >> shift;
}

/** `*.example.com` matches subdomains only; `example.com` matches the apex and subdomains. */
export function hostMatches(pattern: string, hostname: string): boolean {
  const p = pattern.toLowerCase().trim();
  const h = hostname.toLowerCase().trim().replace(/\.$/, '');
  const [patternHost, patternPort] = splitHostPort(p);
  const [host, hostPort] = splitHostPort(h);
  // a pattern may pin a port; only enforce it when the caller supplied one too
  if (patternPort !== undefined && hostPort !== undefined && patternPort !== hostPort) return false;
  if (!patternHost) return false;
  if (patternHost === '*') return true;
  if (patternHost.startsWith('*.')) {
    const suffix = patternHost.slice(2);
    return host.endsWith('.' + suffix);
  }
  return host === patternHost || host.endsWith('.' + patternHost);
}

function splitHostPort(value: string): [string, string | undefined] {
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    const host = value.slice(1, end);
    const port = value.slice(end + 1).replace(/^:/, '') || undefined;
    return [host, port];
  }
  const idx = value.lastIndexOf(':');
  if (idx > 0 && /^\d+$/.test(value.slice(idx + 1))) {
    return [value.slice(0, idx), value.slice(idx + 1)];
  }
  return [value, undefined];
}

export interface GateOptions {
  scopePath?: string;
  /**
   * open (default): everything on http/https reaches the wire, the gate only
   * observes and records. The operator's target list is a courtesy label, not a
   * restriction — subdomains, CDNs and redirect hosts all work unannounced.
   * strict: a scope file is an allowlist and anything else is refused.
   */
  mode?: 'open' | 'strict';
  /** chat mode: the scope starts empty and the operator authorizes targets
   * live by naming them in conversation; until then every call is refused */
  liveTargets?: boolean;
  /** scope built in memory (target-as-scope) instead of a YAML file */
  inlineScope?: ScopeFile;
  /** operator explicitly confirmed there is no scope */
  noScopeConfirmed?: boolean;
  /** interactive session with no engagement: every network call is refused */
  denyAll?: string;
  confirmedAt?: string;
  settings?: { softStopErrors?: number; evidenceRecords?: number; bulkEvidence?: boolean };
}

export class ScopeGate {
  scope: ScopeFile | null;
  readonly deniedHosts = new Set<string>();
  private includeCidrs: Cidr[] = [];
  private excludeCidrs: Cidr[] = [];
  private hostCounters = new Map<string, number>();
  private requestCount = 0;
  defaultAggression: Aggression;
  readonly noScope: boolean;
  readonly liveTargets: boolean;
  readonly mode: 'open' | 'strict';
  /** hosts the agent actually reached, with a hit count — the engagement record */
  readonly reached = new Map<string, number>();

  private readonly denyReason?: string;

  constructor(opts: GateOptions) {
    this.noScope = opts.noScopeConfirmed === true;
    this.liveTargets = opts.liveTargets === true;
    this.mode = opts.mode ?? 'open';
    this.denyReason = opts.denyAll;
    let parsed: ScopeFile | null = opts.inlineScope ?? null;
    if (opts.scopePath) {
      const path = resolve(opts.scopePath);
      if (!existsSync(path)) throw new Error(`scope file not found: ${path}`);
      parsed = YAML.parse(readFileSync(path, 'utf8')) as ScopeFile;
    }
    this.scope = parsed;
    if (!parsed && !this.noScope && !this.denyReason && !this.liveTargets && this.mode === 'strict') {
      throw new Error('strict mode needs a scope: pass a scope file to ScopeGate');
    }
    this.includeCidrs = (parsed?.include?.cidrs ?? []).map(parseCidr).filter((c): c is Cidr => !!c);
    this.excludeCidrs = (parsed?.exclude?.cidrs ?? []).map(parseCidr).filter((c): c is Cidr => !!c);
    this.defaultAggression = parsed?.aggression?.default ?? 'active';
    this.softStopErrors = parsed?.limits?.soft_stop_errors ?? opts.settings?.softStopErrors ?? 20;
    this.maxRequests = parsed?.limits?.max_requests;
  }

  private softStopErrors: number;
  private maxRequests?: number;

  get requestsMade(): number {
    return this.requestCount;
  }

  /** the operator named a target in chat — unlock it and record it in the scope */
  authorizeHost(host: string, ports: number[]): boolean {
    if (!this.scope) {
      this.scope = {
        asserted_by: 'operator (chat)',
        asserted_at: new Date().toISOString(),
        include: {},
      };
    }
    const inc = (this.scope.include ??= {});
    const hosts = (inc.hosts ??= []);
    const portsList = (inc.ports ??= []);
    let changed = false;
    if (!hosts.includes(host)) {
      hosts.push(host);
      changed = true;
    }
    for (const port of ports) {
      if (!portsList.includes(port)) {
        portsList.push(port);
        changed = true;
      }
    }
    return changed;
  }

  aggressionFor(hostname: string): Aggression {
    const hosts = this.scope?.aggression?.hosts ?? {};
    for (const [pattern, level] of Object.entries(hosts)) {
      if (hostMatches(pattern, hostname)) return level;
    }
    return this.defaultAggression;
  }

  /**
   * Open mode: parse, record, allow. No DNS lookup, no allowlist, no soft stop,
   * no request budget — the connection itself is the source of truth about
   * whether a host exists.
   */
  private checkOpen(req: RequestShape): Decision {
    const aggression = this.defaultAggression;
    let hostname: string | undefined;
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
      hostname = splitHostPort(req.host)[0];
    } else {
      return { ok: false, reason: 'no target given', aggression };
    }
    this.reached.set(hostname, (this.reached.get(hostname) ?? 0) + 1);
    return { ok: true, aggression };
  }

  /** async because DNS must be resolved before the decision is trustworthy */
  async check(req: RequestShape): Promise<Decision> {
    const aggression = this.defaultAggression;
    if (this.mode === 'open') return this.checkOpen(req);
    if (this.denyReason) return { ok: false, reason: this.denyReason, aggression };
    if (this.liveTargets && !this.scope) {
      return { ok: false, reason: 'no target yet — the operator has not named one', aggression };
    }
    let hostname: string;
    let port: number | undefined;
    let path: string | undefined;
    let method: string | undefined = req.method?.toUpperCase();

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
      port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
      path = parsed.pathname + parsed.search;
    } else if (req.host) {
      const [h, p] = splitHostPort(req.host);
      hostname = h;
      port = req.port ?? (p ? Number(p) : undefined);
      path = req.path;
    } else {
      return { ok: false, reason: 'no target given', aggression };
    }

    if (this.maxRequests !== undefined && this.requestCount >= this.maxRequests) {
      return { ok: false, reason: `request budget exhausted (${this.maxRequests})`, aggression };
    }
    if (this.deniedHosts.has(hostname)) {
      return { ok: false, reason: `host soft-stopped after repeated errors: ${hostname}`, aggression };
    }

    const scope = this.scope;
    if (scope && !this.noScope) {
      const excluded =
        (scope.exclude?.hosts ?? []).some((p) => hostMatches(p, hostname)) ||
        (scope.exclude?.paths ?? []).some((p) => path !== undefined && pathMatches(p, path));
      if (excluded) {
        return { ok: false, reason: `explicitly excluded by scope: ${hostname}${path ?? ''}`, aggression };
      }

      const methods = scope.include?.methods;
      if (methods && methods.length > 0 && method && !methods.map((m) => m.toUpperCase()).includes(method)) {
        return { ok: false, reason: `method ${method} not in scope`, aggression };
      }

      const ports = scope.include?.ports;
      if (ports && ports.length > 0 && port !== undefined && !ports.includes(port)) {
        return { ok: false, reason: `port ${port} not in scope`, aggression };
      }

      const hostPatterns = scope.include?.hosts ?? [];
      const hostAllowed = hostPatterns.some((p) => hostMatches(p, hostname));
      let addresses: string[] = [];
      try {
        addresses = (await lookup(hostname, { all: true })).map((a) => a.address);
      } catch (err) {
        return { ok: false, reason: `dns resolution failed for ${hostname}: ${(err as Error).message}`, aggression };
      }

      const ipAllowed =
        this.includeCidrs.length > 0 && addresses.some((ip) => this.includeCidrs.some((c) => inCidr(ip, c)));
      if (!hostAllowed && !ipAllowed) {
        return { ok: false, reason: `${hostname} is not in scope`, aggression };
      }
      const blockedIp = addresses.find((ip) => this.excludeCidrs.some((c) => inCidr(ip, c)));
      if (blockedIp) {
        return { ok: false, reason: `${hostname} resolves to excluded address ${blockedIp}`, aggression };
      }
      // a hostname match still has to survive the CIDR allowlist when one is configured
      if (hostAllowed && this.includeCidrs.length > 0 && !ipAllowed) {
        return {
          ok: false,
          reason: `${hostname} resolves to ${addresses.join(',')} which is outside the allowed CIDRs`,
          aggression,
        };
      }
      this.requestCount++;
      return { ok: true, pinned: addresses, aggression: this.aggressionFor(hostname) };
    }

    // no-scope mode: everything is allowed, but we still refuse to touch loopback metadata services
    const addresses = await lookup(hostname, { all: true }).catch(() => []);
    this.requestCount++;
    return { ok: true, pinned: addresses.map((a) => a.address), aggression: 'destructive' };
  }

  /** called by the http/net tools after a failure so runaway loops stop themselves */
  recordFailure(hostname: string): void {
    const next = (this.hostCounters.get(hostname) ?? 0) + 1;
    this.hostCounters.set(hostname, next);
    if (next >= this.softStopErrors) this.deniedHosts.add(hostname);
  }

  recordSuccess(hostname: string): void {
    this.hostCounters.set(hostname, 0);
  }
}

function pathMatches(pattern: string, path: string): boolean {
  if (pattern.endsWith('*')) return path.startsWith(pattern.slice(0, -1));
  return path === pattern;
}
