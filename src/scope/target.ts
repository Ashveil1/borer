// target-as-scope: the operator points the agent at a target and that target
// is the scope. No YAML, no confirmation ritual — the URL on the command line
// is the assertion of authorisation, recorded in the run's audit trail like a
// scope file would be.

import type { ScopeFile } from './gate.js';

export interface ParsedTarget {
  scope: ScopeFile;
  /** canonical form for display, e.g. http://127.0.0.1:8080 */
  label: string;
  host: string;
  ports: number[];
}

/**
 * Accepts `http://host:port`, `https://host`, `host:port` or `host` (with a
 * dot). Bare hosts get ports 80 and 443; an explicit port locks the scope to
 * exactly that port.
 */
export function parseTarget(raw: string): ParsedTarget | null {
  const input = raw.trim().replace(/\/+$/, '');
  if (!input) return null;

  let scheme = 'http';
  let hostPort = input;
  const urlMatch = /^(https?):\/\/(.+)$/i.exec(input);
  if (urlMatch) {
    scheme = urlMatch[1]!.toLowerCase();
    // drop path/query/fragment — the scope is the host and port, not the path
    hostPort = urlMatch[2]!.split(/[/?#]/)[0]!;
  }

  let host = hostPort;
  let ports: number[];
  const portMatch = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(hostPort);
  if (portMatch) {
    host = portMatch[1]!.replace(/^\[|\]$/g, '');
    const port = Number(portMatch[2]);
    if (port < 1 || port > 65535) return null;
    ports = [port];
  } else if (urlMatch) {
    ports = [scheme === 'https' ? 443 : 80];
  } else {
    // bare host: require a dot so task words never become targets
    if (!host.includes('.')) return null;
    ports = [80, 443];
  }

  if (!/^[a-zA-Z0-9._-]+$/.test(host)) return null;
  const label = `${scheme}://${host}${ports.length === 1 ? `:${ports[0]}` : ''}`;

  return {
    label,
    host,
    ports,
    scope: {
      asserted_by: 'operator (target argument)',
      asserted_at: new Date().toISOString(),
      include: { hosts: [host], ports },
    },
  };
}

/** does this positional look like a target rather than task prose? */
export function looksLikeTarget(s: string): boolean {
  return /^(https?:\/\/\S+|[a-zA-Z0-9._-]+:\d{1,5}$|[a-zA-Z0-9._-]*\.[a-zA-Z0-9._-]+$)/.test(s.trim());
}
