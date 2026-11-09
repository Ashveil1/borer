import * as http from 'node:http';
import * as https from 'node:https';
import * as zlib from 'node:zlib';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Tool, ToolContext } from './registry.js';
import { spill } from './registry.js';

const MAX_BODY = 4 * 1024 * 1024;

// ---------------------------------------------------------------- http

export const httpTool: Tool = {
  name: 'http',
  description:
    'Full-control HTTP client. Any method, headers and body; HTTP/1.1 and HTTP/2; per-request TLS verification toggle; redirect control; you get status, headers, timings and the body (large bodies become artifacts). Every request is checked against the engagement scope before it leaves the box, and logged to http.jsonl.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      method: { type: 'string', description: 'default GET' },
      headers: { type: 'object', description: 'header map' },
      body: { type: 'string', description: 'raw request body' },
      body_base64: { type: 'string', description: 'binary body, base64 encoded' },
      redirects: { type: 'number', description: 'max redirects to follow, 0 = do not follow (default 0)' },
      timeout_ms: { type: 'number', description: 'default 30000' },
      verify_tls: { type: 'boolean', description: 'default true' },
      http2: { type: 'boolean', description: 'use HTTP/2 when the scheme is https' },
      max_body: { type: 'number', description: 'bytes to keep before truncating (default 4194304)' },
      decompress: { type: 'boolean', description: 'default true' },
    },
    required: ['url'],
  },
  async run(args, ctx) {
    let url = String(args.url ?? '');
    const method = String(args.method ?? 'GET').toUpperCase();
    const maxRedirects = Number(args.redirects ?? 0);
    let headers: Record<string, string> = normalizeHeaders(args.headers);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const decision = await ctx.gate.check({ url, method });
      if (!decision.ok) {
        ctx.log.append('tool.denied', { tool: 'http', url, method, reason: decision.reason });
        ctx.log.append('scope.violation', { url, method, reason: decision.reason });
        return {
          content: `refused by scope gate: ${decision.reason}\nTarget: ${method} ${url}\nThis is not retryable: the engagement does not cover this target. Report it instead.`,
          isError: true,
        };
      }

      const result = await performRequest(url, {
        method,
        headers,
        body: args.body_base64
          ? Buffer.from(String(args.body_base64), 'base64')
          : args.body !== undefined
            ? Buffer.from(String(args.body), 'utf8')
            : undefined,
        timeoutMs: Number(args.timeout_ms ?? 30_000),
        verifyTls: args.verify_tls !== false,
        pinned: decision.pinned ?? [],
        http2: args.http2 === true,
        decompress: args.decompress !== false,
        maxBody: Number(args.max_body ?? MAX_BODY),
        signal: ctx.signal,
      });

      ctx.log.appendHttp({
        method,
        url,
        requestHeaders: headers,
        status: result.status,
        responseHeaders: result.headers,
        bytes: result.body.length,
        ms: result.totalMs,
        aggression: decision.aggression,
      });

      if (result.error) {
        ctx.gate.recordFailure(new URL(url).hostname);
        return { content: `${method} ${url}\nnetwork error: ${result.error}`, isError: true };
      }
      ctx.gate.recordSuccess(new URL(url).hostname);

      const location = result.headers.location;
      if (location && result.status >= 300 && result.status < 400 && hop < maxRedirects) {
        url = new URL(location, url).toString();
        if (result.status === 303 || ((result.status === 301 || result.status === 302) && method === 'POST')) {
          headers = { ...headers };
          delete headers['content-type'];
          delete headers['content-length'];
        }
        continue;
      }

      const bodyText = result.body.toString('utf8');
      const spilled = spill(ctx, bodyText, 'http', `${method} ${url}`);
      return {
        content: [
          `${method} ${url}`,
          `status ${result.status} ${result.statusText} · ${result.body.length}b · total ${result.totalMs}ms (ttfb ${result.ttfbMs}ms)`,
          result.truncated ? `body truncated at ${result.body.length} bytes (content-length: ${result.headers['content-length'] ?? '?'})` : '',
          '--- headers ---',
          Object.entries(result.headers)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
            .join('\n'),
          '--- body ---',
          spilled.content,
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }
    return { content: `too many redirects (>${maxRedirects})`, isError: true };
  },
};

interface HttpResult {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  totalMs: number;
  ttfbMs: number;
  truncated: boolean;
  error?: string;
}

function normalizeHeaders(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  return out;
}

function performRequest(
  url: string,
  opts: {
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    timeoutMs: number;
    verifyTls: boolean;
    pinned: string[];
    http2: boolean;
    decompress: boolean;
    maxBody: number;
    signal: AbortSignal;
  },
): Promise<HttpResult> {
  return new Promise((done) => {
    const target = new URL(url);
    const isHttps = target.protocol === 'https:';
    const started = Date.now();
    let ttfbMs = 0;

    const headers: Record<string, string> = {
      host: target.host,
      'user-agent': 'codez/0.1',
      accept: '*/*',
      connection: 'close',
      ...opts.headers,
    };
    if (opts.body) headers['content-length'] = String(opts.body.length);
    else if (opts.method === 'POST' || opts.method === 'PUT' || opts.method === 'PATCH') headers['content-length'] = '0';

    const pinnedLookup: net.LookupFunction = (_hostname, lookupOpts, cb) => {
      const family = typeof lookupOpts === 'number' ? lookupOpts : lookupOpts.family ?? 0;
      const candidates = opts.pinned.filter((ip) => family === 0 || (family === 4) === (ip.includes('.') && !ip.includes(':')));
      const address = candidates[0] ?? opts.pinned[0];
      if (!address) {
        (cb as (err: Error | null) => void)(new Error('no pinned address'));
        return;
      }
      (cb as (err: null, address: string, family: number) => void)(null, address, address.includes(':') ? 6 : 4);
    };

    const agent = isHttps
      ? new https.Agent({ keepAlive: false, rejectUnauthorized: opts.verifyTls, lookup: pinnedLookup })
      : new http.Agent({ keepAlive: false, lookup: pinnedLookup });

    const req = (isHttps ? https : http).request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method: opts.method,
        headers,
        agent,
        servername: target.hostname,
        timeout: opts.timeoutMs,
      },
      (res) => {
        ttfbMs = Date.now() - started;
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;

        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBody) {
            truncated = true;
            const room = opts.maxBody - (size - chunk.length);
            if (room > 0) chunks.push(chunk.subarray(0, room));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish());
        res.on('close', () => finish());

        let doneAlready = false;
        function finish() {
          if (doneAlready) return;
          doneAlready = true;
          const raw = Buffer.concat(chunks);
          const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
          let body = raw;
          if (opts.decompress) {
            try {
              if (encoding.includes('gzip')) body = zlib.gunzipSync(raw);
              else if (encoding.includes('deflate')) body = zlib.inflateSync(raw);
              else if (encoding.includes('br')) body = zlib.brotliDecompressSync(raw);
            } catch {
              body = raw;
            }
          }
          done({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers: res.headers,
            body,
            totalMs: Date.now() - started,
            ttfbMs,
            truncated,
          });
        }
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`timeout after ${opts.timeoutMs}ms`));
    });
    req.on('error', (err) => {
      done({
        status: 0,
        statusText: '',
        headers: {},
        body: Buffer.alloc(0),
        totalMs: Date.now() - started,
        ttfbMs,
        truncated: false,
        error: err.message,
      });
    });
    opts.signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// ---------------------------------------------------------------- net

export const netTool: Tool = {
  name: 'net',
  description:
    'Raw TCP client for protocols that are not HTTP: open a socket, send text or hex bytes, optionally wrap TLS, and collect everything the peer sends until a timeout, an idle gap, or a byte pattern appears. Scope-checked like http.',
  parameters: {
    type: 'object',
    properties: {
      host: { type: 'string', description: 'host or host:port' },
      port: { type: 'number' },
      send: { type: 'string', description: 'text to send' },
      send_hex: { type: 'string', description: 'hex bytes to send, e.g. "1603 0100"' },
      tls: { type: 'boolean' },
      server_name: { type: 'string', description: 'SNI override' },
      verify_tls: { type: 'boolean' },
      read_ms: { type: 'number', description: 'how long to keep reading after the last byte (default 3000)' },
      until: { type: 'string', description: 'stop reading once this text appears in the response' },
      max_bytes: { type: 'number', description: 'default 262144' },
    },
    required: ['host'],
  },
  async run(args, ctx) {
    const [rawHost, rawPort] = String(args.host).split(':');
    const host = rawHost!.replace(/^\[|\]$/g, '');
    const port = Number(args.port ?? rawPort ?? 443);
    const decision = await ctx.gate.check({ host, port, method: 'TCP' });
    if (!decision.ok) {
      ctx.log.append('tool.denied', { tool: 'net', host, port, reason: decision.reason });
      return { content: `refused by scope gate: ${decision.reason}`, isError: true };
    }
    const timeout = Math.min(Number(args.read_ms ?? 3000), 120_000);
    const maxBytes = Number(args.max_bytes ?? 262_144);
    const payload = args.send_hex
      ? Buffer.from(String(args.send_hex).replace(/[^0-9a-f]/gi, ''), 'hex')
      : args.send !== undefined
        ? Buffer.from(String(args.send), 'utf8')
        : undefined;

    return new Promise((done) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const started = Date.now();
      const address = decision.pinned?.[0];

      const socket = args.tls
        ? tls.connect({
            host: address ?? host,
            port,
            servername: String(args.server_name ?? host),
            rejectUnauthorized: args.verify_tls !== false,
          })
        : net.connect({ host: address ?? host, port });

      const finish = (note: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        ctx.gate.recordSuccess(host);
        const spilled = spill(ctx, text, 'net', `${host}:${port}`);
        done({
          content: [
            `${host}:${port} ${args.tls ? 'TLS' : 'TCP'} · ${note} · ${body.length}b · ${Date.now() - started}ms`,
            spilled.content,
          ].join('\n'),
        });
      };

      socket.setTimeout(timeout, () => finish('idle timeout'));
      socket.on('connect', () => {
        if (payload) socket.write(payload);
        else if (!args.tls && args.send === undefined) finish('connected, no payload');
      });
      socket.on('secureConnect', () => {
        if (payload) socket.write(payload);
      });
      socket.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          chunks.push(chunk.subarray(0, maxBytes - (size - chunk.length)));
          finish('max_bytes reached');
          return;
        }
        chunks.push(chunk);
        if (args.until && Buffer.concat(chunks).toString('utf8').includes(String(args.until))) finish('matched until-pattern');
      });
      socket.on('end', () => finish('peer closed'));
      socket.on('error', (err) => {
        ctx.gate.recordFailure(host);
        finish(`error: ${err.message}`);
      });
    });
  },
};

// ---------------------------------------------------------------- transform

export const transformTool: Tool = {
  name: 'transform',
  description:
    'Local encode/decode/hash/transform utilities. op = url|urldecode|base64|unbase64|hex|unhex|hash|hmac|jwt|gzip|gunzip|html|htmlunescape|unicode|case|json|jsonpath|charset. Nothing leaves the machine.',
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string' },
      input: { type: 'string' },
      input_hex: { type: 'string' },
      algorithm: { type: 'string', description: 'hash/hmac: md5|sha1|sha256|sha512' },
      key: { type: 'string', description: 'hmac key' },
      offset: { type: 'number', description: 'caesar/case helper offset' },
    },
    required: ['op', 'input'],
  },
  async run(args) {
    const op = String(args.op);
    const input = args.input_hex ? Buffer.from(String(args.input_hex), 'hex').toString('utf8') : String(args.input ?? '');
    const algo = String(args.algorithm ?? 'sha256');
    const hash = () => (algo === 'md5' ? 'md5' : algo === 'sha1' ? 'sha1' : algo === 'sha512' ? 'sha512' : 'sha256');
    try {
      switch (op) {
        case 'url':
          return { content: encodeURIComponent(input) };
        case 'urldecode':
          return { content: decodeURIComponent(input) };
        case 'base64':
          return { content: Buffer.from(input, 'utf8').toString('base64') };
        case 'unbase64':
          return { content: Buffer.from(input, 'base64').toString('utf8') };
        case 'hex':
          return { content: Buffer.from(input, 'utf8').toString('hex') };
        case 'unhex':
          return { content: Buffer.from(input.replace(/[^0-9a-f]/gi, ''), 'hex').toString('utf8') };
        case 'hash':
          return { content: createHash(hash()).update(input).digest('hex') };
        case 'hmac':
          return { content: createHmac(hash(), String(args.key ?? '')).update(input).digest('hex') };
        case 'jwt': {
          const parts = input.split('.');
          if (parts.length < 2) return { content: 'not a jwt', isError: true };
          const decode = (p: string) => Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
          return { content: `header: ${decode(parts[0]!)}\npayload: ${decode(parts[1]!)}\nsignature(b64url): ${parts[2] ?? ''}` };
        }
        case 'gzip':
          return { content: zlib.gzipSync(Buffer.from(input, 'utf8')).toString('base64') + ' (base64)' };
        case 'gunzip':
          return { content: zlib.gunzipSync(Buffer.from(input, 'base64')).toString('utf8') };
        case 'html': {
          const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
          return { content: input.replace(/[&<>"']/g, (c) => map[c]!) };
        }
        case 'htmlunescape':
          return {
            content: input
              .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
              .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'"),
          };
        case 'unicode':
          return { content: [...input].map((c) => (c.codePointAt(0)! > 127 ? `\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}` : c)).join('') };
        case 'case': {
          const offset = Number(args.offset ?? 0);
          return {
            content: input
              .replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + offset) % 26 + 26) % 26 + 97))
              .replace(/[A-Z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 65 + offset) % 26 + 26) % 26 + 65)),
          };
        }
        case 'json':
          return { content: JSON.stringify(JSON.parse(input), null, 2) };
        case 'charset': {
          const buf = Buffer.from(input, 'latin1');
          return { content: `latin1->utf8: ${buf.toString('utf8')}\nutf8->latin1: ${Buffer.from(input, 'utf8').toString('latin1')}` };
        }
        default:
          return { content: `unknown op: ${op}`, isError: true };
      }
    } catch (err) {
      return { content: `error: ${(err as Error).message}`, isError: true };
    }
  },
};

// ---------------------------------------------------------------- diff

export const diffTool: Tool = {
  name: 'diff',
  description:
    'Structural comparison of two responses, files or artifacts: status line, header set differences, body similarity and the changed lines. The core primitive for baseline-vs-payload comparison.',
  parameters: {
    type: 'object',
    properties: {
      a: { type: 'string', description: 'text, or artifact id when a_id is true' },
      b: { type: 'string' },
      a_id: { type: 'boolean' },
      b_id: { type: 'boolean' },
      ignore_whitespace: { type: 'boolean' },
      max_lines: { type: 'number', description: 'default 200' },
    },
    required: ['a', 'b'],
  },
  async run(args, ctx) {
    const load = (value: string, isId: boolean | undefined) => {
      if (!isId) return value;
      const text = ctx.artifacts.read(value);
      if (text === undefined) throw new Error(`unknown artifact ${value}`);
      return text;
    };
    let a: string, b: string;
    try {
      a = load(String(args.a), args.a_id === true);
      b = load(String(args.b), args.b_id === true);
    } catch (err) {
      return { content: `error: ${(err as Error).message}`, isError: true };
    }
    const norm = (t: string) => (args.ignore_whitespace ? t.replace(/\s+/g, ' ').trim() : t);

    const aLines = norm(a).split('\n');
    const bLines = norm(b).split('\n');

    // status/header block if both look like http responses
    const headerInfo = (lines: string[]) => {
      const status = lines.find((l) => /^HTTP\/\d\.\d \d{3}/.test(l)) ?? '';
      const sep = lines.findIndex((l) => l.trim() === '');
      const headers = sep > 0 ? lines.slice(0, sep).filter((l) => l.includes(':')) : [];
      return { status, headers };
    };

    const ha = headerInfo(aLines);
    const hb = headerInfo(bLines);
    const headerDiff =
      ha.headers.length && hb.headers.length
        ? [
            ha.status !== hb.status ? `status: ${ha.status || '?'} -> ${hb.status || '?'}` : '',
            ...ha.headers
              .filter((h) => !hb.headers.includes(h))
              .map((h) => `- header ${h}`),
            ...hb.headers
              .filter((h) => !ha.headers.includes(h))
              .map((h) => `+ header ${h}`),
          ]
            .filter(Boolean)
            .join('\n')
        : '';

    const setA = new Set(aLines.map((l) => l.trim()));
    const setB = new Set(bLines.map((l) => l.trim()));
    const onlyA = [...setA].filter((l) => l !== '' && !setB.has(l));
    const onlyB = [...setB].filter((l) => l !== '' && !setA.has(l));
    const similarity = setA.size + setB.size === 0 ? 1 : (2 * (setA.size - onlyA.length)) / (setA.size + setB.size);
    const maxLines = Number(args.max_lines ?? 200);

    return {
      content: [
        `similarity ${(similarity * 100).toFixed(1)}% · a ${aLines.length} lines · b ${bLines.length} lines`,
        headerDiff,
        onlyA.length === 0 && onlyB.length === 0 ? 'bodies are line-identical' : '',
        '--- only in a ---',
        ...onlyA.slice(0, maxLines).map((l) => `- ${l.slice(0, 400)}`),
        '--- only in b ---',
        ...onlyB.slice(0, maxLines).map((l) => `+ ${l.slice(0, 400)}`),
        onlyA.length + onlyB.length > maxLines ? `(truncated at ${maxLines} changed lines)` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  },
};

// ---------------------------------------------------------------- mutate

export const mutateTool: Tool = {
  name: 'mutate',
  description:
    'Deterministic payload variant generator. Give a seed payload and a set of rules (case, url/base64/hex/double-url encoding, null byte, quote/comment terminators, wrapper contexts, traversal depth, truncation, whitespace substitution) and get back numbered variants you can fire at a parameter.',
  parameters: {
    type: 'object',
    properties: {
      seed: { type: 'string' },
      rules: {
        type: 'array',
        items: { type: 'string' },
        description: 'case | url | url2 | base64 | hex | null | ws | terminator | wrapper | traversal | truncate | unicode',
      },
      contexts: {
        type: 'array',
        items: { type: 'string' },
        description: 'wrappers: quote | doublequote | paren | array | json | html | sql | xml | header',
      },
      traversal_depth: { type: 'number' },
      limit: { type: 'number', description: 'max variants (default 40)' },
      seed_value: { type: 'number', description: 'rng seed; same seed gives the same variants' },
    },
    required: ['seed'],
  },
  async run(args) {
    const seed = String(args.seed);
    const rules = (args.rules as string[] | undefined) ?? ['case', 'url', 'null'];
    const contexts = (args.contexts as string[] | undefined) ?? [];
    const depth = Number(args.traversal_depth ?? 3);
    const limit = Number(args.limit ?? 40);
    const rng = mulberry32(Number(args.seed_value ?? 0x5eed));
    const variants = new Map<string, string>();

    const apply = (input: string) => {
      const out: string[] = [];
      for (const rule of rules) {
        switch (rule) {
          case 'case':
            out.push(input.toUpperCase(), input.toLowerCase(), swapCase(input));
            break;
          case 'url':
            out.push(encodeURIComponent(input));
            break;
          case 'url2':
            out.push(encodeURIComponent(encodeURIComponent(input)));
            break;
          case 'base64':
            out.push(Buffer.from(input, 'utf8').toString('base64'));
            break;
          case 'hex':
            out.push(Buffer.from(input, 'utf8').toString('hex'));
            break;
          case 'null':
            out.push(input.replace(/ /g, '\0'));
            break;
          case 'ws':
            out.push(input.replace(/ /g, '\t'), input.replace(/ /g, '/**/'), input.replace(/ +/g, '%20'));
            break;
          case 'terminator':
            for (const t of ["'", '"', '--', '#', ';', '-- -', '/*', '\0']) out.push(input + t);
            break;
          case 'traversal':
            for (let i = 1; i <= depth; i++) out.push('../'.repeat(i) + input);
            for (let i = 1; i <= depth; i++) out.push('..%2f'.repeat(i) + input);
            break;
          case 'truncate':
            out.push(input.slice(0, Math.max(1, Math.floor(input.length / 2))), input.slice(0, 1));
            break;
          case 'unicode':
            out.push([...input].map((c) => (c.codePointAt(0)! > 127 ? `%u${c.codePointAt(0)!.toString(16)}` : c)).join(''));
            break;
          default:
            out.push(input);
        }
      }
      return out;
    };

    for (const variant of apply(seed)) variants.set(variant, 'rule');
    for (const ctxName of contexts) {
      const wrapped = wrap(seed, ctxName);
      variants.set(wrapped, `context:${ctxName}`);
      for (const variant of apply(wrapped)) variants.set(variant, `${ctxName}+rule`);
    }

    const entries = [...variants.entries()].slice(0, limit);
    return {
      content: [
        `seed: ${JSON.stringify(seed)} · rules: ${rules.join(',')} · contexts: ${contexts.join(',') || '-'} · ${entries.length} variants (rng ${Math.floor(rng() * 1e6)})`,
        ...entries.map(([value, how], i) => `${i + 1}. (${how}) ${JSON.stringify(value)}`),
      ].join('\n'),
    };
  },
};

function swapCase(text: string): string {
  return [...text].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('');
}

function wrap(seed: string, context: string): string {
  switch (context) {
    case 'quote':
      return `'${seed}'`;
    case 'doublequote':
      return `"${seed}"`;
    case 'paren':
      return `(${seed})`;
    case 'array':
      return `[${seed}]`;
    case 'json':
      return `{"k":"${seed}"}`;
    case 'html':
      return `<div>${seed}</div>`;
    case 'sql':
      return `' OR ${seed} --`;
    case 'xml':
      return `<?xml version="1.0"?><x>${seed}</x>`;
    case 'header':
      return `X-Test: ${seed}`;
    default:
      return seed;
  }
}

function mulberry32(a: number): () => number {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export { randomUUID };
