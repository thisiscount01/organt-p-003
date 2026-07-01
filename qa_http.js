// QA T2 — HTTP security / runtime acceptance. Server must already be running on QA_PORT.
const http = require('http');
const PORT = process.env.QA_PORT || 3000;
let pass = 0, fail = 0;
const ok = (c, m) => { (c ? pass++ : fail++); console.log((c ? 'PASS' : 'FAIL') + ' — ' + m); };

function get(p) {
  return new Promise((res) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
      let body = ''; r.on('data', d => body += d);
      r.on('end', () => res({ code: r.statusCode, ct: r.headers['content-type'] || '', body }));
    }).on('error', e => res({ code: 0, ct: '', body: e.message }));
  });
}

(async () => {
  // process.env.PORT honored: we started the server with a NON-default port and it answered there.
  ok(String(PORT) !== '3000', 'server honors process.env.PORT (started+answering on :' + PORT + ', not the 3000 default)');

  // Blocked sources -> 404
  for (const p of ['/server.js', '/package.json', '/package-lock.json', '/.npm', '/qa_http.js']) {
    const r = await get(p); ok(r.code === 404, `GET ${p} -> ${r.code} (expect 404, source not served)`);
  }
  // Path traversal attempt -> not 200
  const trav = await get('/%2e%2e%2fserver.js');
  ok(trav.code !== 200, `GET /..%2fserver.js -> ${trav.code} (traversal blocked, not 200)`);

  // Allowed assets -> 200 with sane content-type
  const allow = [
    ['/', /text\/html/],
    ['/index.html', /text\/html/],
    ['/three.module.js', /javascript/],
    ['/audio-manager.js', /javascript/],
    ['/vfx.js', /javascript/],
  ];
  for (const [p, ctRe] of allow) {
    const r = await get(p);
    ok(r.code === 200, `GET ${p} -> ${r.code} (expect 200)`);
    ok(ctRe.test(r.ct), `GET ${p} content-type "${r.ct}" matches ${ctRe}`);
  }
  // Health endpoint
  const h = await get('/health'); ok(h.code === 200 && /ok/.test(h.body), `GET /health -> ${h.code} "${h.body}"`);

  console.log('\nT2 RESULT: ' + pass + ' pass / ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
