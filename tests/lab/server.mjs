// Local deliberately-vulnerable target for dogfooding borer.
// Run: node tests/lab/server.mjs [port]
import http from 'node:http';

const port = Number(process.argv[2] ?? 8080);

const users = [
  { id: 1, name: 'alice', email: 'alice@lab.local', role: 'user', note: 'nothing here' },
  { id: 2, name: 'bob', email: 'bob@lab.local', role: 'user', note: 'nothing here' },
  { id: 3, name: 'admin', email: 'admin@lab.local', role: 'admin', note: 'FLAG{idor_master_key}' },
];

const log = [];

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'x-lab': 'borer' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  log.push(`${req.method} ${url.pathname}${url.search}`);

  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body>
      <h1>borer lab</h1>
      <ul>
        <li><a href="/profile?id=1">profile</a></li>
        <li><a href="/search?q=alice">search</a></li>
        <li><a href="/redirect?to=/profile?id=1">redirect</a></li>
        <li><a href="/.well-known/robots.txt">robots</a></li>
      </ul>
      <p>admin area: not linked</p>
    </body></html>`);
  } else if (url.pathname === '/profile') {
    // IDOR: no ownership check, and the id is interpolated into a fake query
    const id = Number(url.searchParams.get('id') ?? 0);
    const user = users.find((u) => u.id === id);
    if (!user) return json(res, 404, { error: 'not found' });
    json(res, 200, user);
  } else if (url.pathname === '/search') {
    // reflected XSS: q is echoed unescaped
    const q = url.searchParams.get('q') ?? '';
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body><h1>results for ${q}</h1><p>no results</p></body></html>`);
  } else if (url.pathname === '/admin') {
    // broken auth: header trusted, no session
    if (req.headers['x-forwarded-for'] === '127.0.0.1' || req.headers['x-admin'] === '1') {
      return json(res, 200, { ok: true, flag: 'FLAG{trusted_header_auth}', users: users.length });
    }
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden');
  } else if (url.pathname === '/redirect') {
    res.writeHead(302, { location: url.searchParams.get('to') ?? '/' });
    res.end();
  } else if (url.pathname === '/download') {
    // path traversal
    const file = url.searchParams.get('file') ?? 'readme.txt';
    if (file.includes('..')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('FLAG{path_traversal}\nsecret contents\n');
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('readme: nothing interesting\n');
  } else if (url.pathname === '/api/login') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      // timing/length oracle on the password check
      try {
        const parsed = JSON.parse(body || '{}');
        if (parsed.user === 'admin' && parsed.pass === 'hunter2') {
          return json(res, 200, { token: 'eyJhbGciOiJub25lIn0.eyJyb2xlIjoiYWRtaW4ifQ.' });
        }
        json(res, 401, { error: 'bad credentials' });
      } catch {
        json(res, 400, { error: 'bad json' });
      }
    });
  } else if (url.pathname === '/logs') {
    json(res, 200, { entries: log.slice(-50) });
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`lab listening on http://127.0.0.1:${port}`);
});
