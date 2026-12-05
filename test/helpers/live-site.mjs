import { createServer } from 'node:http';

export const CLIENT_ID = 'fixture-client-id';
export const CLIENT_SECRET = 'fixture-client-secret';
export const RELEASE = 'abc0123def4567890abc0123def4567890abc0123';
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#3344ff"/></svg>';
const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>Verdict module regression fixture</title>
  <link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/app.css"></head>
  <body><header><nav>VERDICT <span>Decisions</span></nav></header><main></main>
  <script type="module" src="/app.js"></script></body></html>`;

export async function startLiveSite() {
  const state = { broken: true, mode: 'app', requests: [], release: RELEASE };
  const server = createServer((req, res) => {
    const { pathname: path } = new URL(req.url, 'http://127.0.0.1');
    const id = req.headers['cf-access-client-id'];
    const secret = req.headers['cf-access-client-secret'];
    state.requests.push({ path, id, secret, cookie: req.headers.cookie });
    const authorized = id === CLIENT_ID && secret === CLIENT_SECRET;
    const respond = (status, type, body) => res.writeHead(status, { 'content-type': type }).end(body);
    if (path === '/healthz') return respond(200, 'application/json', JSON.stringify({ release: state.release }));
    if (path === '/app') {
      if (state.mode === 'login') {
        return res.writeHead(302, { location: '/cdn-cgi/access/login?session=discarded' }).end();
      }
      if (state.mode === 'redirect') {
        return res.writeHead(302, { location: state.redirect, 'set-cookie': 'CF_Authorization=fixture-cookie; Path=/app; HttpOnly' }).end();
      }
      if (state.mode === 'open-red') return respond(503, 'text/html', '<main>Service unavailable</main>');
      if (state.mode === 'actor') {
        return respond(200, 'text/html', HTML.replace('</nav>', '</nav><span class="actor">' + id + '</span>'));
      }
      if (state.mode === 'reflected-secret') {
        return respond(200, 'text/html', HTML.replace('</body>', '<iframe src="/api/identity"></iframe></body>'));
      }
      if (authorized) res.setHeader('set-cookie', 'CF_Authorization=fixture-cookie; Path=/app; HttpOnly');
      return respond(200, 'text/html', state.mode === 'violations'
        ? HTML.replace('<script type="module" src="/app.js"></script>', '<script src="/errors.js"></script><script>void 0</script>')
        : HTML);
    }
    if (path === '/cdn-cgi/access/login') return respond(200, 'text/html', '<main>Cloudflare Access login fixture</main>');
    if (path === '/app.js') {
      return respond(200, 'text/javascript', `import { render } from './app-kit.js'; render(); fetch('/api/boot');`);
    }
    if (path === '/app-kit.js') {
      if (state.broken && !authorized) return respond(401, 'text/plain', 'Authentication required');
      return respond(200, 'text/javascript', `export function render() {
        document.querySelector('main').innerHTML = '<section><p>DECISION RECORD</p><h1>Review production readiness</h1><p>The decision workspace is hydrated.</p></section>';
      }`);
    }
    if (path === '/api/boot') {
      return respond(state.mode === 'api-denied' || !authorized ? 403 : 200, 'application/json', '{}');
    }
    if (path === '/api/identity') return respond(200, 'text/html', '<p>' + CLIENT_SECRET + '</p>');
    if (path === '/errors.js') return respond(200, 'text/javascript',
      `document.querySelector('main').innerHTML = '<div class="overflow">Visible content<img width="30" height="30" src="/broken.png"></div>';
      console.error('fixture error'); throw new Error('fixture page error');`);
    if (path === '/broken.png') return respond(200, 'image/png', 'invalid image contents');
    if (path === '/mark.svg') return respond(200, 'image/svg+xml', ICON);
    if (path === '/app.css') return respond(200, 'text/css', `
      *{box-sizing:border-box}body{margin:0;background:#f4f2ee;color:#19201f;font:18px system-ui}
      nav{background:#152520;color:#fff;padding:22px 40px;font-weight:800;letter-spacing:3px}
      nav span{margin-left:30px;font-weight:400;letter-spacing:0;color:#d0dfd7}
      main{min-height:180px;padding:48px 40px} section{background:white;border:1px solid #d5dad4;border-radius:12px;padding:25px;max-width:740px}
      h1{font-size:clamp(28px,6vw,46px);margin:10px 0}.overflow{width:1680px}
    `);
    return respond(404, 'text/plain', 'not found');
  });
  server.prependListener('request', (_req, res) => {
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'");
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state, url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
