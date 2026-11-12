import * as http from 'node:http';
import * as net from 'node:net';
import * as https from 'node:https';
import type { ScopeGate } from './gate.js';
import type { EventLog } from '../log/events.js';

export interface ChildProxyHandle {
  url: string;
  port: number;
  close(): Promise<void>;
  stats(): { allowed: number; denied: number };
}

/**
 * L2 enforcement: every child process (bash, curl, python, a script the model
 * wrote) gets HTTP_PROXY/HTTPS_PROXY pointed here, and this proxy refuses
 * anything the scope gate denies. Without it, `bash` would be a hole straight
 * through the scope.
 *
 * Known limit: a statically linked binary or a raw AF_INET socket can ignore
 * the proxy env vars. Closing that gap needs the namespace/iptables layer,
 * which is deliberately not in v1.
 */
export async function startChildProxy(gate: ScopeGate, log: EventLog): Promise<ChildProxyHandle> {
  const stats = { allowed: 0, denied: 0 };

  const server = http.createServer((req, res) => {
    void handlePlain(req, res);
  });

  server.on('connect', (req, socket: net.Socket, head: Buffer) => {
    void handleConnect(req, socket, head);
  });

  async function handlePlain(req: http.IncomingMessage, res: http.ServerResponse) {
    const target = req.url ?? '';
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      res.writeHead(400).end('codez proxy: absolute-form URL required');
      return;
    }
    const decision = await gate.check({ url: parsed.toString(), method: req.method });
    if (!decision.ok) return denyPlain(res, parsed.toString(), decision.reason ?? 'out of scope');
    stats.allowed++;
    log.appendHttp({ via: 'proxy', method: req.method, url: parsed.toString() });

    const isHttps = parsed.protocol === 'https:';
    const headers = { ...req.headers, host: parsed.host } as http.OutgoingHttpHeaders;
    delete headers['proxy-connection'];

    const upstream = (isHttps ? https : http).request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: req.method,
        headers,
        servername: parsed.hostname,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(`codez proxy upstream error: ${err.message}`);
    });
    req.pipe(upstream);
  }

  async function handleConnect(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    const [hostRaw, portRaw] = (req.url ?? '').split(':');
    const host = (hostRaw ?? '').replace(/^\[|\]$/g, '');
    const port = Number(portRaw ?? 443);

    const decision = await gate.check({ host, port, method: 'CONNECT' });
    if (!decision.ok) {
      stats.denied++;
      log.append('tool.denied', { via: 'proxy', host, port, reason: decision.reason });
      log.append('scope.violation', { via: 'proxy', host, port, reason: decision.reason });
      socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    stats.allowed++;
    log.appendHttp({ via: 'proxy', method: 'CONNECT', url: `${host}:${port}` });

    const address = decision.pinned?.[0];
    const target = net.connect({ host: address ?? host, port }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    target.on('error', (err) => {
      log.append('tool.result', { via: 'proxy', host, port, error: err.message });
      if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n');
    });
    socket.on('error', () => target.destroy());
    socket.setTimeout(120_000, () => {
      target.destroy();
      socket.destroy();
    });
  }

  function denyPlain(res: http.ServerResponse, url: string, reason: string) {
    stats.denied++;
    log.append('tool.denied', { via: 'proxy', url, reason });
    log.append('scope.violation', { via: 'proxy', url, reason });
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end(`codez scope gate refused this request: ${reason}\n`);
  }

  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    stats: () => ({ ...stats }),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** env vars that make curl/wget/python/node/git honour the scope gate */
export function proxyEnv(url: string): Record<string, string> {
  // No loopback exemption: the target itself is often 127.0.0.1 (labs, local
  // services, SSRF testing). Exempting loopback would let shell traffic to the
  // target bypass the gate and the audit entirely — the exact hole this proxy
  // exists to close. The provider client runs in the parent process and does
  // not read these vars (undici ignores proxy env), so nothing breaks.
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
  };
}
