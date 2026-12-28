// A gh for `zforge setup`: it keeps state in state.json next to it, serves o/r from a local bare repository, and
// (on a terminal) asks for a secret's value as gh does.
export const SETUP_GH = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(__dirname);
const args = process.argv.slice(2);
if (args[0] === 'auth') process.exit(0);
const file = path.join(dir, 'state.json');
const s = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(s, null, 1));
fs.appendFileSync(path.join(dir, 'calls'), (process.env.GH_HOST || '-') + ' ' + args.join(' ').split('\\n')[0] + '\\n');
const answer = (o, code = 0) => { process.exitCode = code; process.stdout.write(JSON.stringify(o)); };
const no = (status, message) => { process.stderr.write('gh: ' + message + ' (HTTP ' + status + ')'); answer({ message, status: String(status) }, 1); };
const missing = () => no(404, 'Not Found');
const git = (...a) => spawnSync('git', ['--git-dir', path.join(dir, 'github/o/r.git'), ...a], { maxBuffer: 1 << 28 });
const names = (list) => answer([{ total_count: list.length, secrets: list.map((name) => ({ name })) }]);
const put = (list, x) => { if (!list.includes(x)) list.push(x); };
(() => {
if (args[0] === 'secret') {
  process.stdout.write('? Paste your secret ');
  const b = Buffer.alloc(4096);
  const value = b.subarray(0, fs.readSync(0, b)).toString().trim();
  if (!value) process.exit(1);
  const env = args.indexOf('--env');
  if (env < 0) put(s.secrets, args[2]); else put(s.envSecrets[args[env + 1]] ??= [], args[2]);
  save();
  return process.stdout.write('\\u2713 Set secret ' + args[2] + '\\n');
}
if (args[1] === '-i') return process.stdout.write('HTTP/2.0 200 OK\\r\\n' + (s.scopes === undefined ? '' : 'X-Oauth-Scopes: ' + s.scopes + '\\r\\n') + '\\r\\n{"login":"octo"}');
let method = 'GET';
const rest = args.slice(1);
if (rest[0] === '-X') method = rest.splice(0, 2)[1];
const url = rest.shift();
const input = rest.indexOf('--input');
const body = input < 0 ? undefined : JSON.parse(fs.readFileSync(rest[input + 1]));
if (s.failAfter && method === 'PUT' && url.endsWith('actions/permissions/workflow')) { s.fail = s.failAfter; save(); }
if (s.fail && new RegExp(s.fail[0]).test(method + ' ' + url)) return no(s.fail[1], s.fail[2]);
if (url === 'user') {
  // \`plan: 'refused'\`: the login is read once, and a later read of the plan is refused.
  if (s.plan === 'refused' && s.loginRead) return no(403, 'Resource not accessible');
  s.loginRead = true; save();
  // With gh's normal scopes GitHub answers \`plan: null\`.
  return answer({ login: s.login, plan: s.plan === null || s.plan === 'refused' ? null : { name: s.plan } });
}
if (url.startsWith('users/')) return answer({ id: url.length, type: 'User' });
if (url.startsWith('orgs/')) return answer({ plan: { name: s.plan } });
// The owner's .github repository: its folders of issue forms, or an answer that is no 404.
if (url.startsWith('repos/o/.github/contents/')) {
  if (s.ownerForms === 'refused') return no(403, 'API rate limit exceeded');
  const list = s.ownerForms[url.slice('repos/o/.github/contents/'.length)];
  return list ? answer(list) : missing();
}
const sub = url.replace(/^repos\\/o\\/r\\/?/, '');
const p = sub.replace(/\\?.*$/, '');
let m;
if (args.includes('-f')) {
  const posted = Object.fromEntries(args.filter((a, i) => args[i - 1] === '-f').map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  fs.writeFileSync(path.join(dir, 'posted.json'), JSON.stringify(posted));
  s.pulls.push({ number: 12, html_url: 'https://github.com/o/r/pull/12', head: { ref: posted.head } });
  save();
  return answer({ number: 12, html_url: 'https://github.com/o/r/pull/12' });
}
if (method === 'PUT' && p === 'actions/permissions/workflow') { s.actions = true; save(); return answer({}); }
if (method === 'PUT' && (m = /^environments\\/([^/]+)$/.exec(p))) {
  if (body.reviewers && s.refuseReviewers) return no(422, 'Failed to create the environment protection rule. Please ensure the billing plan supports the required reviewers protection rule.');
  if (s.refuseEnvironments) return no(422, 'Environments are not available for this plan');
  s.environments[m[1]] = !!body.reviewers; save(); return answer({ name: m[1] });
}
if (method === 'POST' && p === 'labels') { put(s.labels, body.name); save(); return answer(body); }
if (method === 'POST' && p === 'rulesets') { s.rules.push(body); save(); return answer({ id: 1 }); }
if (method !== 'GET') return no(500, 'unexpected ' + method + ' ' + url);
if (p === '') return answer({ default_branch: s.defaultBranch, fork: s.fork, private: s.private, owner: { login: 'o', type: s.noOwnerType ? undefined : s.organisation ? 'Organization' : 'User' }, permissions: { admin: s.admin, push: s.push } });
if (p.startsWith('branches/') && p.endsWith('/protection')) return s.admin ? no(404, 'Branch not protected') : missing();
if (p.startsWith('branches/')) {
  const at = git('rev-parse', '--verify', '-q', 'refs/heads/' + decodeURIComponent(p.slice(9)));
  return at.status === 0 ? answer({ commit: { sha: at.stdout.toString().trim() } }) : missing();
}
if (sub.startsWith('pulls?state=open&head=')) return answer(s.pulls.filter((x) => sub.endsWith(':' + x.head.ref)));
if (sub.startsWith('pulls?')) return answer([[]]);
if ((m = /^git\\/trees\\/([0-9a-f]+)$/.exec(p))) return answer({ tree: git('ls-tree', ...(sub.includes('recursive') ? ['-r'] : []), m[1]).stdout.toString().split('\\n').filter(Boolean).map((l) => { const [head, name] = l.split('\\t'); const [mode, type, sha] = head.split(' '); return { path: name, mode, type, sha }; }) });
if ((m = /^git\\/blobs\\/([0-9a-f]+)$/.exec(p))) return answer({ encoding: 'base64', content: git('cat-file', 'blob', m[1]).stdout.toString('base64') });
if ((m = /^collaborators\\/([^/]+)\\/permission$/.exec(p))) {
  const login = m[1].toLowerCase();
  if (s.bots.includes(login)) return answer({ permission: 'write', user: { type: 'Bot' } });
  if (s.writers.includes(login)) return answer({ permission: 'write', user: { type: 'User' } });
  return s.readers.includes(login) ? answer({ permission: 'read', user: { type: 'User' } }) : missing();
}
if ((m = /^git\\/commits\\/([0-9a-f]+)$/.exec(p))) {
  const [tree, ...parents] = git('log', '-1', '--format=%T %P', m[1]).stdout.toString().trim().split(' ');
  return answer({ sha: m[1], tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) });
}
if (p === 'collaborators') return answer([s.writers.map((login) => ({ login, type: 'User', permissions: { push: true } }))]);
if (p === 'actions/secrets') return s.admin ? names(s.secrets) : missing();
if (p === 'actions/organization-secrets') return s.admin ? names(s.orgSecrets) : missing();
if ((m = /^environments\\/([^/]+)\\/secrets$/.exec(p))) return s.admin ? names(s.envSecrets[m[1]] ?? []) : missing();
if ((m = /^labels\\/(.+)$/.exec(p))) {
  const hit = s.labels.find((l) => l.toLowerCase() === decodeURIComponent(m[1]).toLowerCase());
  return hit ? answer({ name: hit }) : missing();
}
if ((m = /^environments\\/([^/]+)$/.exec(p))) return m[1] in s.environments ? answer({ protection_rules: s.environments[m[1]] ? [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] : [] }) : missing();
if (p === 'actions/permissions/workflow') return s.admin ? answer({ can_approve_pull_request_reviews: s.actions }) : no(403, 'Must have admin rights');
if (p === 'rules/branches/main') {
  const rules = s.rules.flatMap((r) => r.rules).concat(s.checks.length ? [{ type: 'required_status_checks', parameters: { required_status_checks: s.checks.map((context) => ({ context })) } }] : []);
  return answer(args.includes('--slurp') ? [rules] : rules);
}
if (p === 'rulesets') return answer([s.rules.map((r) => ({ name: r.name }))]);
missing();
})();
`;

export const startState = (): Record<string, unknown> => ({
  labels: [], secrets: [], orgSecrets: [], envSecrets: {}, environments: {}, actions: false, rules: [], checks: [], pulls: [],
  writers: ['octo', 'alice', 'bob'], readers: ['reader'], bots: [], defaultBranch: 'main', admin: true, push: true, private: false, fork: false, organisation: false, plan: 'free', ownerForms: {}, login: 'octo',
});
