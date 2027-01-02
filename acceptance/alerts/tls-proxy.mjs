// `alerts.url` must be https. This passes https://localhost:8443 on to the GlitchTip on 127.0.0.1:8000, with a
// throwaway certificate: node tls-proxy.mjs <key.pem> <cert.pem>
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';

const [key, cert] = process.argv.slice(2);
createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
  console.log(req.method, req.url);
  const out = request({ host: '127.0.0.1', port: 8000, method: req.method, path: req.url, headers: { ...req.headers, host: '127.0.0.1:8000' } }, (answer) => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
  });
  out.on('error', () => res.writeHead(502).end());
  req.pipe(out);
}).listen(8443, '127.0.0.1');
