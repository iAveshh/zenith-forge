#!/usr/bin/env node
// A stand-in for `gh`, for runs without GitHub: it keeps issues, comments and pull requests in state.json next to it.
// Start it with {"repository":{"private":true},"issues":[],"comments":[],"pulls":[],"calls":[],"next":100}.
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(__dirname, 'state.json');

// zforge makes several calls at once: one call at a time reads and changes the state. A folder is the lock.
const lock = path.join(__dirname, 'state.lock');
const pause = new Int32Array(new SharedArrayBuffer(4));
for (const end = Date.now() + 20_000; ; Atomics.wait(pause, 0, 0, 10)) {
  try {
    fs.mkdirSync(lock);
    break;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (Date.now() > end) {
      process.stderr.write('stand-in gh: ' + lock + ' is still there after 20 seconds; remove it if no run is going');
      process.exit(1);
    }
  }
}
process.on('exit', () => fs.rmdirSync(lock));

const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const at = args.indexOf('--input');
const body = at < 0 ? undefined : JSON.parse(fs.readFileSync(args[at + 1], 'utf8'));
const method = args[1] === '-X' ? args[2] : 'GET';
const url = new URL(args[1] === '-X' ? args[3] : args[1], 'https://api.github.com/');
const p = url.pathname.replace('/repos/o/r', '');
s.calls.push({ call: method + ' ' + url.pathname + url.search, body });
const now = new Date().toISOString();
const bot = { login: 'github-actions[bot]' };
const issue = (n) => s.issues.find((i) => i.number === Number(n));
let out = {};
let m;
if (p === '') out = s.repository;
else if (method === 'GET' && p === '/issues') out = [s.issues];
else if (method === 'POST' && p === '/issues') {
  const made = { number: s.next++, title: body.title, body: body.body, state: 'open', state_reason: null, user: bot, created_at: now, closed_at: null, closed_by: null, labels: [] };
  s.issues.push(made);
  out = { number: made.number };
} else if (method === 'POST' && p === '/labels') out = {};
else if ((m = /^\/issues\/(\d+)\/labels$/.exec(p))) issue(m[1]).labels.push(...body.labels);
else if ((m = /^\/issues\/comments\/(\d+)$/.exec(p))) Object.assign(s.comments.find((c) => c.id === Number(m[1])), { body: body.body, updated_at: now });
else if ((m = /^\/issues\/(\d+)\/comments$/.exec(p))) {
  if (method === 'GET') out = [s.comments.filter((c) => c.issue === Number(m[1]))];
  else {
    out = { id: s.next++ };
    s.comments.push({ id: out.id, issue: Number(m[1]), body: body.body, user: bot, created_at: now, updated_at: now });
  }
} else if ((m = /^\/issues\/(\d+)$/.exec(p))) {
  if (method === 'PATCH') Object.assign(issue(m[1]), body);
  out = issue(m[1]);
} else if (p === '/pulls') out = [s.pulls.filter((x) => 'o:' + x.head.ref === url.searchParams.get('head'))];
else {
  process.stderr.write('unexpected ' + method + ' ' + p);
  process.exit(1);
}
// A whole file or the old one, never a half.
fs.writeFileSync(file + '.new', JSON.stringify(s));
fs.renameSync(file + '.new', file);
process.stdout.write(JSON.stringify(out));
