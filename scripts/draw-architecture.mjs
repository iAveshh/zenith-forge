// Draws the three pictures of the docs, into docs/images:
//
//   architecture-light.svg   the overview (1000 wide)
//   architecture-detail.svg  the architecture in detail, for engineers (1600 wide)
//   banner.svg               the banner (1280 wide)
//
// One white picture for every reader, on dark pages too: the background is part of it.
//
// The fonts and icons are not dependencies of this repository. Install them for one run,
// from the repository root (package.json stays as it is):
//
//   npm install --no-save opentype.js@1.3.4 @fontsource/ibm-plex-sans@5.3.1 @fontsource/ibm-plex-mono@5.3.2 lucide-static@0.468.0
//   node scripts/draw-architecture.mjs [output-folder]
//
// (Version 6 of the font packages ships woff2 only, which opentype.js cannot read.)
//
// The output folder is docs/images unless you name another one. All text is drawn as letter
// outlines, so a picture looks the same on a machine without the font. Licences:
// docs/third-party.md and docs/images/LICENSES.md.
//
// Colours carry a meaning, and it is the same in all pictures:
//   solid navy           zforge's own trusted code
//   cream, thin border   AI agents
//   ember ring or line   a person's decision, and the ticket's path
//   white                yours, or outside
// Ember is never used for small letters on white.
//
// The script prints a warning when a text is smaller than 13 units on a 1000-wide canvas (or the
// same on screen on a wider one), is near the border, is near another text, crosses the edge of a
// box, or when a line runs through a text or a box. A good run prints nothing.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INSTALL = 'npm install --no-save opentype.js@1.3.4 @fontsource/ibm-plex-sans@5.3.1 @fontsource/ibm-plex-mono@5.3.2 lucide-static@0.468.0';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modules = join(root, 'node_modules');
const missing = ['opentype.js', '@fontsource/ibm-plex-sans', '@fontsource/ibm-plex-mono', 'lucide-static'].filter((name) => !existsSync(join(modules, name, 'package.json')));
if (missing.length) {
  console.error(`Missing: ${missing.join(', ')}. Run this in ${root}, then run the script again:\n  ${INSTALL}`);
  process.exit(1);
}

const opentype = createRequire(import.meta.url)('opentype.js');
const plex = (family, weight) => opentype.loadSync(join(modules, `@fontsource/ibm-plex-${family}/files/ibm-plex-${family}-latin-${weight}-normal.woff`));
// r: regular, b: medium, h: headings (semi-bold), m: commands, file names and job names (mono)
const fonts = { r: plex('sans', 400), b: plex('sans', 500), h: plex('sans', 600), m: plex('mono', 500) };

// The colours of the logo, white, and tints of navy. Nothing else.
const NAVY = '#16283F';
const EMBER = '#E8743B';
const CREAM = '#F4F1EA';
const WHITE = '#FFFFFF';
const MUTE = '#5B6878'; // secondary text on light
const ARROW = '#7C889A';
const EDGE = '#A9B3C1'; // the border of an agent's box
const LINE = '#DDE2E8';
const PALE = '#EEF1F5';
const ON_NAVY = '#C3CAD5'; // secondary text on navy
const NAVY_LINE = '#3A4A62';
const LANE_CREAM = '#FBFAF7'; // cream, halfway to white

// The zforge logo (docs/images/zforge-logo.svg): the anvil and the spark, in a 200 x 200 square.
const ANVIL = 'M32 84H168V106C148 106 128 112 122 124V132H140V156H60V132H78V124C74 110 54 106 32 84Z';
const SPARK = 'M100 28L108 44L124 52L108 60L100 76L92 60L76 52L92 44Z';

/** One decimal place at most. */
const n = (value) => +value.toFixed(1);
const escape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const overlap = (p, q, pad = 0) => p[0] < q[2] + pad && q[0] < p[2] + pad && p[1] < q[3] && q[1] < p[3];

/** One picture: the drawing helpers, and what is needed to warn about a crowded result. */
function picture(name, W, H, title, description, pad = 6) {
  let svg = '';
  const texts = []; // [x1, y1, x2, y2, the text]
  const boxes = []; // [x1, y1, x2, y2]: no text may cross its edge, no line may run through it
  const segments = []; // the straight parts of the lines: [x1, y1, x2, y2]
  const glyphs = new Map(); // id of a letter -> its outline, '' for a space
  const smallest = (13 * W) / 1000;
  const warn = (...words) => console.warn(`${name}:`, ...words);
  const out = (line) => (svg += line + '\n');

  const width = (s, size, font = 'r') => fonts[font].getAdvanceWidth(s, size);

  const text = (s, x, y, { size = 15, font = 'r', fill = NAVY, anchor = 'start' } = {}) => {
    const w = width(s, size, font);
    if (anchor === 'middle') x -= w / 2;
    if (anchor === 'end') x -= w;
    if (size < smallest - 0.05) warn('small', s, size);
    if (x < 8 || x + w > W - 8 || y > H - 6) warn('edge', s);
    texts.push([x, y - size * 0.74, x + w, y + size * 0.22, s]);
    // Each letter's outline is kept once, in font units, and used wherever it stands: a much smaller file.
    const face = fonts[font];
    let uses = '';
    face.forEachGlyph(s, x, y, size, {}, (glyph, glyphX) => {
      const id = `${font}${glyph.index}`;
      if (!glyphs.has(id)) glyphs.set(id, glyph.getPath(0, 0, face.unitsPerEm).toPathData(0));
      if (glyphs.get(id)) uses += `<use href="#${id}" x="${Math.round(((glyphX - x) * face.unitsPerEm) / size)}"/>`;
    });
    out(`<g fill="${fill}" transform="translate(${n(x)} ${n(y)}) scale(${+(size / face.unitsPerEm).toFixed(5)})">${uses}</g>`);
    return w;
  };

  // A label that reads from bottom to top, centred on (x, y).
  const upright = (s, x, y, options) => {
    const size = options.size;
    out(`<g transform="rotate(-90 ${x} ${y})">`);
    text(s, x, y + size * 0.26, { ...options, anchor: 'middle' });
    out('</g>');
    const half = width(s, size, options.font) / 2;
    texts[texts.length - 1] = [x - size / 2, y - half, x + size / 2, y + half, s];
  };

  // A Lucide icon, centred on (x, y).
  const icon = (iconName, x, y, size, colour, stroke = 2) => {
    const shapes = readFileSync(join(modules, `lucide-static/icons/${iconName}.svg`), 'utf8')
      .replace(/<!--.*?-->/s, '')
      .replace(/<svg[^>]*>|<\/svg>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    out(`<g transform="translate(${n(x - size / 2)} ${n(y - size / 2)}) scale(${+(size / 24).toFixed(3)})" fill="none" stroke="${colour}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">${shapes}</g>`);
  };

  // The anvil and the spark without the square, `height` high, with the left top corner at (x, y).
  const mark = (x, y, height) => {
    const s = height / 128;
    out(`<g transform="translate(${n(x - 32 * s)} ${n(y - 28 * s)}) scale(${+s.toFixed(4)})"><path d="${ANVIL}" fill="${CREAM}"/><path d="${SPARK}" fill="${EMBER}"/></g>`);
    return 136 * s;
  };

  // `check`: texts may not cross the edge of this box and lines may not run through it.
  const rect = (x, y, w, h, fill, { radius = 8, stroke, strokeWidth = 1.5, dash, check = false } = {}) => {
    if (check) boxes.push([x, y, x + w, y + h]);
    out(`<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="${radius}" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="${strokeWidth}"` : ''}${dash ? ` stroke-dasharray="${dash}"` : ''}/>`);
  };

  // A line through `points` (each part straight up, down or across), corners rounded, arrow heads as asked.
  const line = (points, { colour = ARROW, strokeWidth = 2, dash, head = true, tail = false, size = 10, radius = 8 } = {}) => {
    for (let i = 1; i < points.length; i++) segments.push([...points[i - 1], ...points[i]]);
    const toward = (a, b, d) => {
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return [a[0] + ((b[0] - a[0]) * d) / length, a[1] + ((b[1] - a[1]) * d) / length];
    };
    const drawn = points.map((p) => [...p]);
    // The stroke stops inside the head, so that it does not stick out of its point.
    if (head) drawn[drawn.length - 1] = toward(points.at(-1), points.at(-2), size * 0.7);
    if (tail) drawn[0] = toward(points[0], points[1], size * 0.7);
    let d = `M${drawn[0].map(n).join(' ')}`;
    for (let i = 1; i < drawn.length - 1; i++) {
      const before = toward(drawn[i], drawn[i - 1], radius);
      const after = toward(drawn[i], drawn[i + 1], radius);
      d += `L${before.map(n).join(' ')}Q${drawn[i].map(n).join(' ')} ${after.map(n).join(' ')}`;
    }
    d += `L${drawn.at(-1).map(n).join(' ')}`;
    out(`<path d="${d}" fill="none" stroke="${colour}" stroke-width="${strokeWidth}" stroke-linecap="butt"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`);
    const arrow = (tip, from) => {
      const [bx, by] = toward(tip, from, size);
      const dx = ((tip[1] - from[1]) / Math.hypot(tip[0] - from[0], tip[1] - from[1])) * size * 0.55;
      const dy = ((from[0] - tip[0]) / Math.hypot(tip[0] - from[0], tip[1] - from[1])) * size * 0.55;
      out(`<path d="M${n(tip[0])} ${n(tip[1])}L${n(bx + dx)} ${n(by + dy)}L${n(bx - dx)} ${n(by - dy)}z" fill="${colour}"/>`);
    };
    if (head) arrow(points.at(-1), points.at(-2));
    if (tail) arrow(points[0], points[1]);
  };

  const finish = () => {
    for (let i = 0; i < texts.length; i++) {
      for (let k = i + 1; k < texts.length; k++) if (overlap(texts[i], texts[k], 6)) warn('near', texts[i][4], '|', texts[k][4]);
    }
    for (const t of texts) {
      for (const b of boxes) {
        const inside = t[0] >= b[0] + pad && t[2] <= b[2] - pad && t[1] >= b[1] + 2 && t[3] <= b[3] - 2;
        if (overlap(t, b, 4) && !inside) warn('crosses or is near a box edge', t[4]);
      }
    }
    for (const s of segments) {
      const area = [Math.min(s[0], s[2]), Math.min(s[1], s[3]), Math.max(s[0], s[2]) + 0.1, Math.max(s[1], s[3]) + 0.1];
      for (const t of texts) if (overlap(area, t, 4)) warn('line through or near', t[4]);
      for (const b of boxes) if (overlap(area, [b[0] + 1, b[1] + 1, b[2] - 1, b[3] - 1])) warn('line through a box', s.join(' '), '|', b.join(' '));
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d"><title id="t">${escape(title)}</title><desc id="d">${escape(description)}</desc>\n<defs>${[...glyphs].filter(([, d]) => d).map(([id, d]) => `<path id="${id}" d="${d}"/>`).join('')}</defs>\n${svg}</svg>\n`;
  };

  rect(0, 0, W, H, WHITE, { radius: 0 });
  return { out, width, text, upright, icon, mark, rect, line, finish };
}

// ---------------------------------------------------------------------------------------------
// Picture 1: the overview. The zforge command on top, then your repository with three lanes
// (You, AI agents, zforge) and the ticket's path through them, then what it fits.
function overview() {
  const p = picture('overview', 1000, 868, 'How zenith-forge works',
    'The zforge command has setup, check, settings and update; you can also ask the assistant. It changes the settings file zforge.yaml and zforge files in your GitHub repository through a pull request that you merge. A ticket then moves between three lanes. You write the ticket, approve the spec and the plan, and merge. A high-risk change also needs a named reviewer, and a deploy, if you set one up, needs your approval. AI agents write the spec, the plan and the code, verify it and review it; the AI review can send the change back to the builder. zforge, which is plain code and not AI, picks the next step, runs your tests itself, looks for keys and packages with known problems, guards its own files, records steps and spend, merges finished changes in turn when you ask, and deploys only verified code. It fits GitHub issues or Jira, Claude Code (Copilot is early), runs on GitHub or your computer, uses your tests and your CI, and your deploy command if you have one.');
  const { text, icon, rect, line, out, width } = p;

  // --- The command, in zforge's navy.
  rect(16, 16, 968, 112, NAVY, { check: true });
  p.mark(38, 45, 52);
  text('zforge', 108, 72, { size: 30, font: 'h', fill: CREAM });
  text('one command to learn', 108, 98, { size: 13, fill: ON_NAVY });
  const commands = [
    ['wand-sparkles', 'setup', 'sets it up'],
    ['stethoscope', 'check', 'finds problems'],
    ['sliders-horizontal', 'settings', 'change them'],
    ['refresh-cw', 'update', 'new version'],
  ];
  const question = '“Why is change 31 stuck?”';
  const bubble = 964 - (width(question, 14.5, 'b') + 28);
  const wide = commands.map(([, command, words]) => Math.max(23 + width(command, 15, 'm'), width(words, 13)));
  const start = 108 + width('one command to learn', 13);
  const gap = (bubble - start - wide.reduce((sum, w) => sum + w, 0)) / (commands.length + 1);
  let at = start + gap;
  commands.forEach(([name, command, words], k) => {
    icon(name, at + 8, 66, 16, ON_NAVY, 1.8);
    text(command, at + 23, 72, { size: 15, font: 'm', fill: CREAM });
    text(words, at, 98, { size: 13, fill: ON_NAVY });
    at += wide[k] + gap;
  });
  out(`<path d="M${n(bubble + 8)} 38H956a8 8 0 0 1 8 8V92a8 8 0 0 1-8 8H${n(bubble + 24)}l-14 11V100h-2a8 8 0 0 1-8-8V46a8 8 0 0 1 8-8z" fill="${CREAM}"/>`);
  text('or ask the assistant', bubble + 14, 63, { size: 13, fill: MUTE });
  text(question, bubble + 14, 86, { size: 14.5, font: 'b' });

  // --- The repository box, with the arrow from the command into it.
  const top = 170;
  const you = top + 60;
  const agents = you + 160;
  const zf = agents + 176;
  const end = zf + 184;
  line([[500, 128], [500, top]], { colour: NAVY, strokeWidth: 2 });
  text('file changes arrive as a pull request you merge', 516, 155, { size: 13, fill: MUTE });

  // The lanes first, the frame over them.
  rect(16, agents, 968, zf - agents, LANE_CREAM, { radius: 0 });
  out(`<path d="M16 ${zf}H984V${end - 8}a8 8 0 0 1-8 8H24a8 8 0 0 1-8-8z" fill="${NAVY}"/>`);
  rect(16, top, 968, end - top, 'none', { stroke: LINE });
  out(`<path d="M16 ${you}H984M16 ${agents}H984" stroke="${LINE}" stroke-width="1.5"/>`);

  icon('github', 47, top + 30, 20, NAVY);
  text('Your GitHub repository', 68, top + 37, { size: 18, font: 'h' });
  {
    const words = 'your settings in one file';
    const nameWidth = width('zforge.yaml', 15, 'm');
    const w = nameWidth + width(words, 13) + 44;
    const x = 968 - w;
    rect(x, top + 12, w, 36, PALE, { check: true });
    text('zforge.yaml', x + 16, top + 35, { size: 15, font: 'm' });
    text(words, x + 28 + nameWidth, top + 35, { size: 13, fill: MUTE });
  }

  const laneName = (y, name, lines, ink, mute) => {
    text(name, 36, y, { size: 20, font: 'h', fill: ink });
    lines.forEach((words, i) => text(words, 36, y + 24 + i * 19, { size: 13, fill: mute }));
  };
  laneName(you + 86, 'You', ['decide'], NAVY, MUTE);
  laneName(agents + 68, 'AI agents', ['do the work'], NAVY, MUTE);
  laneName(zf + 70, 'zforge', ['keeps the rules.', 'Plain code, not AI'], CREAM, ON_NAVY);

  // --- The ticket's path: straight inside a lane, an S-curve between lanes.
  const Y = { y: you + 90, o: you + 90, a: agents + 68, z: zf + 74 };
  // [kind, x, icon, title, subtitle]. y = you, o = you, only sometimes, a = AI agents, z = zforge.
  const steps = [
    ['y', 185, 'ticket', 'Write a ticket'],
    ['a', 247, 'file-text', 'Spec'],
    ['y', 309, 'check', 'Approve spec'],
    ['a', 371, 'list-checks', 'Plan'],
    ['y', 433, 'check', 'Approve plan'],
    ['a', 495, 'hammer', 'Build'],
    ['a', 562, 'shield-check', 'Verify'],
    ['a', 629, 'scan-eye', 'AI review'],
    ['o', 696, 'user', 'Named reviewer', 'high risk only'],
    ['o', 820, 'check', 'Approve deploy', 'if you deploy'],
    ['z', 880, 'rocket', 'Deploy'],
    ['y', 942, 'git-merge', 'Merge'],
  ];
  let path = `M${steps[0][1]} ${Y.y}`;
  for (let k = 1; k < steps.length; k++) {
    const [kind, x] = steps[k];
    const [before, from] = steps[k - 1];
    const middle = (from + x) / 2;
    path += Y[before] === Y[kind] ? `H${x}` : `C${middle} ${Y[before]} ${middle} ${Y[kind]} ${x} ${Y[kind]}`;
  }
  out(`<path d="${path}" fill="none" stroke="${EMBER}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`);

  // The loop from "AI review" back to "Build".
  const low = Y.a + 78;
  out(`<path d="M629 ${Y.a + 54}v${low - Y.a - 66}q0 12-12 12H507q-12 0-12-12v-${low - Y.a - 65}" fill="none" stroke="${ARROW}" stroke-width="1.8" stroke-dasharray="4 5"/><path d="M495 ${Y.a + 52}l-5.5 10h11z" fill="${ARROW}"/>`);
  {
    const w = width('fix and repeat', 13);
    rect(562 - w / 2 - 8, low - 10, w + 16, 20, LANE_CREAM, { radius: 4 });
    text('fix and repeat', 562, low + 4, { size: 13, fill: MUTE, anchor: 'middle' });
  }

  // --- The steps: rings for yours, squares for the agents' and for zforge's.
  for (const [kind, x, name, title, subtitle] of steps) {
    const y = Y[kind];
    if (kind === 'y' || kind === 'o') {
      out(`<circle cx="${x}" cy="${y}" r="26" fill="${WHITE}"/><circle cx="${x}" cy="${y}" r="22" fill="${WHITE}" stroke="${EMBER}" stroke-width="${kind === 'y' ? 2.5 : 2}"${kind === 'o' ? ' stroke-dasharray="4 5"' : ''}/>`);
      icon(name, x, y, 22, NAVY, name === 'check' ? 2.4 : 1.9);
      text(title, x, y - (subtitle ? 54 : 36), { size: 14, font: 'b', anchor: 'middle' });
      if (subtitle) text(subtitle, x, y - 36, { size: 13, fill: MUTE, anchor: 'middle' });
    }
    if (kind === 'a') {
      rect(x - 23, y - 23, 46, 46, CREAM, { stroke: EDGE });
      icon(name, x, y, 25, NAVY, 1.6);
      text(title, x, y + 44, { size: 14, font: 'b', anchor: 'middle' });
    }
    if (kind === 'z') {
      rect(x - 23, y - 23, 46, 46, NAVY, { stroke: EMBER, strokeWidth: 2, dash: '4 5' });
      icon(name, x, y, 25, CREAM, 1.6);
      text(title, x, y + 47, { size: 14, font: 'b', fill: CREAM, anchor: 'middle' });
      text('verified code only', x, y + 68, { size: 13, fill: ON_NAVY, anchor: 'middle' });
    }
  }

  // --- zforge's six rules, in two columns.
  const rules = [
    ['route', 'Picks the next step'],
    ['flask-conical', 'Runs your tests itself'],
    ['key-round', 'Looks for keys and bad packages'],
    ['lock', 'Guards its own files'],
    ['folder-check', 'Records steps and spend'],
    ['git-merge', 'Merges in turn, when you ask'],
  ];
  rules.forEach(([name, words], k) => {
    const x = k < 3 ? 236 : 522;
    const y = zf + 48 + (k % 3) * 44;
    icon(name, x, y, 21, ON_NAVY, 1.7);
    text(words, x + 22, y + 5, { size: 14.5, fill: CREAM });
  });

  // --- What it fits.
  text('Fits what you have', 36, end + 38, { size: 18, font: 'h' });
  const fits = [
    ['Tickets', 'GitHub issues or Jira'],
    ['AI agent', 'Claude Code (Copilot: early)'],
    ['Runs on', 'GitHub or your computer'],
    ['Your checks', 'your tests, your CI too'],
    ['Deploy', 'your command, if any'],
  ];
  fits.forEach(([name, words], k) => {
    const x = [36, 208, 432, 632, 822][k];
    text(name, x, end + 72, { size: 14, font: 'b' });
    text(words, x, end + 94, { size: 13, fill: MUTE });
  });
  return p.finish();
}

// ---------------------------------------------------------------------------------------------
// Picture 2: the architecture in detail. Left: people and their tools. Centre: the jobs of the
// workflow, with `run` opened up. Right: what is outside. Bottom: your repository.
function detail() {
  const p = picture('detail', 1600, 1460, 'zforge architecture in detail',
    'People and their tools, on the left. A ticket is a GitHub issue or a Jira ticket. Approvals are the labels for spec and plan, the deploy approval (the GitHub environment, or a label) and a named reviewer for high risk. A person merges with the comment /zforge merge, or by hand, straight into the default branch. Comments are /zforge revise, fix, update, merge and allow, /decide and /dismiss. On a member\'s computer: the zforge command (setup, check, settings, update, identity), the assistant (Claude Code with zforge\'s tools), zforge run for local runs, and the read-only status app. '
    + 'In the centre, GitHub Actions runs .github/workflows/zforge.yml. The jobs in order: gate finds the change, and one run of a change goes at a time; run does the agent stages; deploy-check decides whether to ask for the environment approval; deploy waits for the approval, runs the tests again and deploys only the verified code (it may start one agent run first, to record a last checkpoint); line merges finished changes into the default branch one at a time, when a person asks. '
    + 'Inside run, trusted steps surround one AI agent. The job first takes the tool and settings from the default branch and reads the ticket as untrusted data. Then, up to 6 rounds in a job: work out the risk tier; scan for keys (Betterleaks) and packages (OSV-Scanner); pick the next stage, or stop to wait for a person; one AI agent run for the stage (spec, plan, build, verify, AI review by a read-only reviewer, or fix), with a second opinion from the advisor or the reviewer agent at checkpoints; check the protected files and rewind the branch if they changed; run the tests itself after build and verify; save evidence and spend. '
    + 'Jobs around it: settle and settle-deploy take back what a job that did not succeed left unchecked; restart starts the next AI review run; jira-report tells the Jira ticket; health checks the settings every week. '
    + 'Your GitHub repository, at the bottom. The pull request holds the description, comments, AI review threads and spend. The change branch zforge/<id> holds code, tests and zforge-evidence/<id>/ with spec, plan, tests, reviews, scans and cost. The trusted default branch holds zforge.yaml, the .zforge tool, the workflow, the skills and project notes in AGENTS.md. '
    + 'Outside, on the right: staging or sandbox (your deploy command); the model provider (Claude with an API key or subscription, OpenRouter, or with Copilot, which is early, also your own endpoint); package registries; the OSV list of known problems; your own CI checks (optional); Jira Cloud (optional). The network limit (off, report or enforce) stands between install, tests and agent and the outside. In the picture it stands before the package registries and the model provider. It works in GitHub runs with Claude Code only, and does not limit the AI reviewer or the deploy command.', 14);
  const { text, upright, rect, line, out, icon, width } = p;

  const S = 21; // the smallest text: 13 units on a 1000-wide canvas
  const small = { size: S, fill: MUTE };
  const onNavy = { size: S, fill: ON_NAVY };
  const head = { size: 23, font: 'h' };
  const lines = (list, x, y, options, step = 27) => list.forEach((s, i) => text(s, x, y + i * step, options));

  // --- Title.
  out(`<g transform="translate(32 26) scale(0.29)"><rect width="200" height="200" rx="26" fill="${NAVY}"/><path d="${ANVIL}" fill="${CREAM}"/><path d="${SPARK}" fill="${EMBER}"/></g>`);
  text('zforge architecture in detail', 108, 66, { size: 34, font: 'h' });

  // --- Left: people and their tools.
  text('People and their tools', 32, 145, head);
  const person = (y, h, title, list, options = small) => {
    rect(32, y, 292, h, WHITE, { stroke: EMBER, strokeWidth: 2, check: true });
    text(title, 50, y + 34, { size: 22, font: 'h' });
    lines(list, 50, y + 65, options);
  };
  // Each box is as high as its words; the gaps between them are the same.
  person(170, 88, 'Ticket', ['GitHub issue or Jira']);
  person(289, 168, 'Approvals', ['labels: spec, plan', 'deploy: environment', 'or a label', 'named reviewer']);
  person(488, 168, 'Comments', ['/zforge revise', '/zforge fix, update', '/zforge merge, allow', '/decide, /dismiss'], { size: S, font: 'm', fill: NAVY });

  rect(32, 695, 292, 353, WHITE, { stroke: LINE, check: true });
  text('Member’s computer', 50, 729, { size: 22, font: 'h' });
  const tool = (y, name, list, font = 'm') => {
    text(name, 50, y, { size: S, font });
    lines(list, 50, y + 26, small, 25);
  };
  tool(767, 'zforge', ['setup, check, settings,', 'update, identity']);
  tool(853, 'assistant', ['Claude Code with', 'zforge’s tools'], 'b');
  tool(939, 'zforge run', ['local runs, push the branch']);
  tool(1000, 'status app', ['read-only cards'], 'b');

  // --- Centre: GitHub Actions.
  rect(368, 106, 820, 942, WHITE, { stroke: NAVY, strokeWidth: 2, radius: 8 });
  const used = (() => { text('GitHub Actions', 388, 145, head); return width('GitHub Actions', 23, 'h'); })();
  text('.github/workflows/zforge.yml', 388 + used + 18, 145, { size: S, font: 'm', fill: MUTE });

  // The jobs, in order.
  const JOB_Y = 170;
  const JOB_H = 124;
  const job = (x, w, name, list) => {
    rect(x, JOB_Y, w, JOB_H, NAVY, { check: true });
    text(name, x + w / 2, JOB_Y + 34, { size: 22, font: 'm', fill: CREAM, anchor: 'middle' });
    lines(list, x + w / 2, JOB_Y + 65, { ...onNavy, anchor: 'middle' }, 25);
  };
  job(380, 128, 'gate', ['finds the', 'change,', 'one queue']);
  job(529, 104, 'run', ['agent', 'stages']);
  job(654, 188, 'deploy-check', ['ask for', 'approval?']);
  job(863, 164, 'deploy', ['approval,', 'tests again,', 'verified code']);
  job(1048, 128, 'line', ['merges', 'in turn,', 'if asked']);
  // A person approves the deploy: an ember ring.
  rect(859, JOB_Y - 4, 172, JOB_H + 8, 'none', { radius: 8, stroke: EMBER, strokeWidth: 2.5, dash: '6 5' });
  const mid = JOB_Y + JOB_H / 2;
  for (const [a, b] of [[508, 529], [633, 654], [842, 859]]) line([[a, mid], [b, mid]], { colour: NAVY });
  line([[1031, mid], [1048, mid]], { colour: NAVY, dash: '4 3' });

  // People start and steer a run: the ticket's path, in ember.
  const trunk = { colour: EMBER, strokeWidth: 2.5 };
  line([[324, mid], [380, mid]], trunk);
  line([[324, 373], [350, 373], [350, mid]], { ...trunk, head: false });
  line([[324, 572], [350, 572], [350, 365]], { ...trunk, head: false });

  // --- Inside run.
  line([[581, JOB_Y + JOB_H], [581, 320]], { colour: NAVY, head: false });
  rect(380, 320, 796, 582, PALE);
  text('Inside run', 398, 356, { size: 22, font: 'h' });
  text('up to 6 rounds in one job', 1158, 356, { ...small, anchor: 'end' });

  const step = (x, y, w, title, sub, h = 76) => {
    rect(x, y, w, h, NAVY, { check: true });
    text(title, x + w / 2, y + 32, { size: S, font: 'h', fill: CREAM, anchor: 'middle' });
    text(sub, x + w / 2, y + 60, { ...onNavy, anchor: 'middle' });
  };
  // Once, before the rounds.
  step(396, 376, 368, 'Take tool and settings', 'from the default branch');
  step(792, 376, 368, 'Read the ticket', 'as untrusted data');
  line([[764, 414], [792, 414]], { colour: NAVY });
  line([[976, 452], [976, 476], [566, 476], [566, 500]], { colour: NAVY });

  // The rounds.
  step(396, 500, 340, 'Risk tier, then scans', 'Betterleaks, OSV-Scanner');
  step(776, 500, 384, 'Pick the next stage', 'or stop and wait for a person');
  line([[736, 538], [776, 538]], { colour: NAVY });

  rect(430, 612, 244, 150, CREAM, { stroke: EDGE, check: true });
  text('Second opinion', 552, 648, { size: S, font: 'h', anchor: 'middle' });
  lines(['advisor or', 'reviewer agent,', 'at checkpoints'], 552, 682, { ...small, anchor: 'middle' });

  rect(702, 612, 452, 150, CREAM, { stroke: EDGE, check: true });
  text('One AI agent run per stage', 928, 646, { size: S, font: 'h', anchor: 'middle' });
  const chips = ['Spec', 'Plan', 'Build', 'Verify', 'AI review', 'Fix'];
  chips.forEach((name, i) => {
    const x = 718 + (i % 3) * 143;
    const y = 660 + Math.floor(i / 3) * 46;
    rect(x, y, 134, 38, WHITE, { stroke: EDGE, radius: 6, check: true });
    text(name, x + 67, y + 26, { size: S, anchor: 'middle' });
  });
  line([[674, 687], [702, 687]], { colour: NAVY, dash: '4 3', head: false });
  line([[968, 576], [968, 612]], { colour: NAVY });

  step(396, 810, 228, 'Save evidence', 'and spend');
  step(648, 810, 228, 'Run tests itself', 'after build, verify');
  step(900, 810, 260, 'Check protected files', 'rewind if changed');
  line([[1030, 762], [1030, 810]], { colour: NAVY });
  line([[900, 848], [876, 848]], { colour: NAVY });
  line([[648, 848], [624, 848]], { colour: NAVY });
  // Back to the start of the next round.
  line([[412, 810], [412, 576]], { colour: NAVY });

  // --- Jobs around these.
  const around = (x, w, name, list) => {
    rect(x, 914, w, 122, NAVY, { check: true });
    text(name, x + w / 2, 946, { size: S, font: 'm', fill: CREAM, anchor: 'middle' });
    lines(list, x + w / 2, 975, { ...onNavy, anchor: 'middle' }, 24);
  };
  around(380, 220, 'settle', ['and settle-deploy:', 'take back what', 'was not checked']);
  around(616, 180, 'restart', ['starts the next', 'AI review run']);
  around(812, 180, 'health', ['weekly check', 'of the settings']);
  around(1008, 168, 'jira-report', ['tells the Jira', 'ticket']);

  // --- Right: outside.
  text('Outside', 1316, 145, head);
  const outside = (y, h, title, list) => {
    rect(1316, y, 252, h, WHITE, { stroke: LINE, check: true });
    text(title, 1330, y + 32, { size: S, font: 'h' });
    lines(list, 1330, y + 60, small, 25);
  };
  outside(170, 82, 'Staging or sandbox', ['your deploy command']);
  outside(304, 82, 'Your CI checks', ['optional: ci.enabled']);
  outside(438, 107, 'Package registries', ['used by the', 'install command']);
  outside(597, 157, 'Model provider', ['Claude: API key', 'or subscription;', 'OpenRouter;', 'Copilot (early)']);
  outside(806, 107, 'Known problems', ['OSV list, for the', 'package scan']);
  outside(965, 82, 'Jira Cloud', ['optional']);
  const thin = { colour: ARROW, strokeWidth: 1.5, size: 9 };
  for (const y of [345, 491, 860]) line([[1176, y], [1316, y]], thin);
  line([[1176, 1006], [1316, 1006]], thin);
  line([[940, JOB_Y - 4], [940, 154]], { colour: NAVY, head: false });
  line([[940, 154], [1296, 154], [1296, 211], [1316, 211]], { colour: NAVY });

  // The network limit: a dashed band before what agent-written code reaches. Before the
  // arrow to the model provider, which is drawn over it.
  rect(1238, 422, 44, 348, WHITE, { radius: 8, stroke: NAVY, strokeWidth: 1.5, dash: '7 5' });
  upright('network limit', 1260, 586, { size: S, font: 'b' });
  line([[1154, 687], [1316, 687]], { colour: NAVY, tail: true });

  // --- Bottom: your repository.
  rect(32, 1138, 1536, 210, PALE);
  icon('github', 796, 1167, 22, NAVY);
  text('Your GitHub repository', 818, 1175, head);
  const store = (x, w, title) => {
    rect(x, 1190, w, 142, WHITE, { stroke: LINE, check: true });
    text(title, x + 20, 1222, { size: 22, font: 'h' });
  };
  store(56, 544, 'Pull request');
  lines(['description and comments,', 'AI review threads, spend'], 76, 1260, small);
  store(624, 452, 'Change branch');
  text('zforge/<id>', 624 + 20 + width('Change branch', 22, 'h') + 14, 1222, { size: S, font: 'm' });
  text('code and tests', 644, 1257, small);
  text('zforge-evidence/<id>/', 644, 1287, { size: S, font: 'm' });
  text('spec, plan, tests, reviews, scans, cost', 644, 1316, small);
  store(1100, 444, 'Default branch');
  icon('lock', 1322, 1214, 20, NAVY);
  text('trusted', 1340, 1222, small);
  text('zforge.yaml   .zforge/', 1120, 1257, { size: S, font: 'm' });
  text('workflow and skills', 1120, 1287, small);
  text('AGENTS.md: project notes', 1120, 1316, small);

  // The repository and the jobs.
  line([[174, 1048], [174, 1190]], { colour: NAVY });
  text('pull requests', 190, 1094, small);
  line([[500, 1048], [500, 1190]], { colour: NAVY });
  text('comments, spend', 516, 1094, small);
  line([[730, 1048], [730, 1190]], { colour: NAVY, tail: true });
  text('code, evidence', 746, 1094, small);
  line([[1130, 1190], [1130, 1048]], { colour: NAVY });
  text('tool and settings', 1114, 1094, { ...small, anchor: 'end' });
  line([[1176, 250], [1208, 250], [1208, 1190]], { colour: NAVY });
  text('merge', 1224, 1094, small);

  // A merge by hand goes straight to the default branch.
  rect(1316, 1072, 252, 52, WHITE, { stroke: EMBER, strokeWidth: 2, check: true });
  text('merge by hand', 1442, 1105, { size: S, font: 'h', anchor: 'middle' });
  line([[1420, 1124], [1420, 1190]], { colour: EMBER, strokeWidth: 2.5 });

  // --- The legend, and the network limit said in words.
  const legend = [
    [56, NAVY, NAVY, 'zforge’s code, trusted'],
    [376, CREAM, EDGE, 'AI agents, output checked'],
    [736, WHITE, EMBER, 'a person decides'],
    [1006, WHITE, ARROW, 'yours, or outside'],
  ];
  for (const [x, fill, stroke, words] of legend) {
    rect(x, 1375, 30, 22, fill, { radius: 4, stroke, strokeWidth: stroke === EMBER ? 2.5 : 1.5 });
    text(words, x + 42, 1394, { size: S });
  }
  rect(56, 1419, 30, 22, WHITE, { radius: 4, stroke: NAVY, strokeWidth: 1.5, dash: '7 5' });
  text('network limit (off, report or enforce; Claude Code on GitHub): covers install, tests and agent, not the AI reviewer or the deploy command', 98, 1436, small);
  return p.finish();
}

// ---------------------------------------------------------------------------------------------
// Picture 3: the banner.
function banner() {
  const p = picture('banner', 1280, 280, 'zforge', 'zforge: from ticket to reviewed pull request, with a person at every gate.');
  p.rect(0, 0, 1280, 280, NAVY, { radius: 0 });
  const words = 'From ticket to reviewed pull request, with a person at every gate';
  // The mark, 220 to the left of the words' edge: the group stands with equal margins.
  const left = (1280 - (220 + p.width(words, 27))) / 2;
  p.mark(left, 66, 148);
  p.text('zforge', left + 216, 142, { size: 104, font: 'h', fill: CREAM });
  p.rect(left + 222, 168, 56, 4, EMBER, { radius: 2 });
  p.text(words, left + 220, 216, { size: 27, fill: ON_NAVY });
  return p.finish();
}

const folder = resolve(process.argv[2] ?? join(root, 'docs/images'));
mkdirSync(folder, { recursive: true });
for (const [name, draw] of [['architecture-light', overview], ['architecture-detail', detail], ['banner', banner]]) writeFileSync(join(folder, `${name}.svg`), draw());
