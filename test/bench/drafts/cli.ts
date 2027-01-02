// The trusted steps of the draft test: `npm run bench:drafts -- <command>`. hash, read-prepare, read-check, judge.
// What agents wrote is data here: it is never run, never printed and never part of a path. Test support, never bundled.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { chance, judge, judgeCheck, KINDS, pairs, readerCheck, type Measure, type Side, type SideFacts, type TextCount } from './judge.js';
import { checkAnswer, prepareReading, readerTask, secondAsk, textHash, type Checked, type KeyEntry } from './reading.js';
import { reportText, resultLine, type Mode, type ReportInput } from './report.js';

/** A refusal: one line on stderr, exit 1. */
class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

const MODES = ['compare', 'check', 'chance', 'reader'] as const;
const FACTS = ['setVersion', 'runnerCommit', 'model', 'harnessVersion'] as const;

interface Meta { runnerCommit?: string; setVersion?: string; skillsHash?: string; model?: string; harnessVersion?: string; imported?: boolean }
interface RunFile { run: number; dir: string; end: string; costUsd: number | null; models: string[] }
interface Key { ticket: string; setVersion: string; hasOrder: boolean; entries: KeyEntry[] }
type ReadCount = TextCount & { sha256?: string | null };
/** One item of the reader, so that a person can check the counts. judge reads neither list. */
interface ItemLine { side: Side; run: number; kind: string; quote?: string; ticketQuote?: string; file?: string; why: string }
interface Lines { items: ItemLine[]; refusedItems: ItemLine[] }
interface Reading extends Lines { ticket: string; setVersion: string; reader: string; readerCostUsd: number | null; texts: ReadCount[]; refused: number; refusedFirst: number | null; problem: string | null; usage: Record<string, number>[] }
/** What a first answer gave, kept beside --ask for the case that the second call gives nothing. */
interface First extends Lines { costUsd: number | null; reader: string; texts: ReadCount[]; refusedFirst: number | null; problem: string | null; usage: Record<string, number>[] }
interface Answer { subtype?: unknown; is_error?: unknown; result?: unknown; total_cost_usd?: unknown; modelUsage?: unknown; num_turns?: unknown; usage?: unknown }

/** JSON.parse's own message quotes the file, which may be an agent's words: only the path is named. */
function readJson<T>(path: string): T {
  const text = readFileSync(path, 'utf8');
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    refuse(`not valid JSON: ${path}`);
  }
  if (typeof v !== 'object' || v === null) refuse(`not a JSON object: ${path}`);
  return v as T;
}

const writeJson = (path: string, v: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(v, null, 2));
};

/** The regular files of a folder, by their relative paths with /, sorted. A link or a special file is refused. */
function filesOf(root: string, at = root): string[] {
  const st = lstatSync(at);
  if (!st.isDirectory()) refuse(`${at} is a ${st.isSymbolicLink() ? 'link' : 'file'}, not a folder`);
  return readdirSync(at, { withFileTypes: true })
    .flatMap((e) => {
      const path = join(at, e.name);
      if (e.isDirectory()) return filesOf(root, path);
      if (!e.isFile()) refuse(`${path} is a link or a special file`);
      return [relative(root, path).split(sep).join('/')];
    })
    .sort();
}

function hashSkills(dir: string): string {
  const h = createHash('sha256');
  for (const f of filesOf(dir)) {
    const bytes = readFileSync(join(dir, f));
    // The length ends each file, so that no two folders give the same stream.
    h.update(`${f}\0${bytes.length}\0`).update(bytes);
  }
  return h.digest('hex');
}

const characters = (dir: string): number => filesOf(dir).reduce((n, f) => n + readFileSync(join(dir, f), 'utf8').length, 0);

const ticketId = (id: string): string => (/^[A-Za-z0-9][\w.-]*$/.test(id) ? id : refuse('a ticket id may hold letters, digits, ".", "_" and "-" only'));

/** The runs of one side's folder of a ticket, as its run.json files say. */
function runsIn(base: string): RunFile[] {
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((n) => /^\d+$/.test(n) && existsSync(join(base, n, 'run.json')))
    .map((n) => {
      const r = readJson<{ end?: unknown; costUsd?: unknown; models?: unknown }>(join(base, n, 'run.json'));
      const models = Array.isArray(r.models) ? r.models.map(String) : [];
      return { run: Number(n), dir: join(base, n), end: String(r.end), costUsd: typeof r.costUsd === 'number' ? r.costUsd : null, models };
    })
    .sort((a, b) => a.run - b.run);
}

/**
 * Only texts that were written alike are compared: every fact equal in every meta.json. December's texts are marked
 * `imported` and carry the set version alone, which only the mode reader takes.
 */
function alike(metas: Meta[], mode: Mode): void {
  if (mode !== 'reader' && metas.some((m) => m.imported)) refuse('imported texts can only be read in the mode reader');
  const fields = metas.every((m) => m.imported) ? (['setVersion'] as const) : FACTS;
  for (const field of fields) {
    // Missing on every side would pass for equal.
    if (metas.some((m) => typeof m[field] !== 'string' || m[field] === '')) refuse(`the meta.json files lack ${field}`);
    if (new Set(metas.map((m) => m[field])).size > 1) refuse(`the meta.json files differ in ${field}`);
  }
}

const sidesOf = (mode: Mode): Side[] => (mode === 'chance' ? ['old'] : ['old', 'new']);
const modeOf = (v: string): Mode => (MODES.includes(v as Mode) ? (v as Mode) : refuse(`--mode must be one of ${MODES.join(', ')}`));

function readPrepare(o: Record<string, string>): void {
  const mode = modeOf(o['mode'] ?? 'compare');
  const id = ticketId(o['ticket']);
  const out = resolve(o['out']);
  const keyFile = resolve(o['key']);
  const seed = Number(o['seed'] ?? '20270102');
  if (!Number.isInteger(seed)) refuse('--seed must be a whole number');
  // The reader's folder must never hold the key.
  if (!relative(out, keyFile).startsWith('..')) refuse('--key must lie outside --out');
  const setVersion = readFileSync(join(o['set'], 'VERSION'), 'utf8').trim();
  const bases = sidesOf(mode).map((side) => ({ side, base: join(o['in'], side, id) }));
  const metas = bases.map(({ side, base }) => (existsSync(join(base, 'meta.json')) ? readJson<Meta>(join(base, 'meta.json')) : refuse(`meta.json of the ${side} side is missing`)));
  alike(metas, mode);
  if (metas[0].setVersion !== setVersion) refuse('the meta.json files differ in setVersion from the set');
  const texts = bases.flatMap(({ side, base }) => runsIn(base).filter((r) => r.end === 'draft').map((r) => ({ side, run: r.run, dir: r.dir })));
  const orders = readJson<Record<string, unknown>>(join(o['set'], 'orders.json'));
  // A value that is no order would silently leave its ticket without one.
  if (Array.isArray(orders) || !Object.values(orders).every((v) => typeof v === 'string' && v.trim() !== '')) refuse('orders.json must give each ticket a text that is not empty');
  const order = Object.hasOwn(orders, id) ? (orders[id] as string) : null;
  const key: Key = { ticket: id, setVersion, hasOrder: order !== null, entries: [] };
  // Only questions: there is nothing to read, and no task says so to the workflow.
  if (texts.length > 0) {
    const faults = (name: string): string => readFileSync(join(o['set'], 'faults', name), 'utf8');
    const general = faults('general.md');
    const known = faults(`${id}.md`);
    const entries = prepareReading({ dir: out, seedDir: join(o['set'], 'seeds', id), ticket: join(o['set'], 'tickets', `${id}.md`), texts, seed });
    key.entries = entries.map((e) => ({ ...e, sha256: textHash(texts.find((t) => t.side === e.side && t.run === e.run)!.dir)! }));
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(join(dirname(keyFile), 'task.md'), readerTask({ letters: key.entries.map((e) => e.letter), general, known, order }));
  }
  writeJson(keyFile, key);
}

/** Turns and token numbers of one call of the reader; [] when its result names none. */
function usageOf(a: Answer): Record<string, number>[] {
  const tokens = typeof a.usage === 'object' && a.usage !== null ? Object.entries(a.usage) : [];
  const numbers = [['turns', a.num_turns], ...tokens].filter((e): e is [string, number] => typeof e[1] === 'number');
  return numbers.length === 0 ? [] : [Object.fromEntries(numbers)];
}

const cut = (v: string | undefined): string | undefined => v?.slice(0, 200);

function linesOf(c: Checked, entries: KeyEntry[]): Lines {
  const line = (x: Checked['accepted'][number], why: string): ItemLine => {
    const { side, run } = entries.find((e) => e.letter === x.letter)!;
    return { side, run, kind: x.kind, quote: cut(x.item.quote), ticketQuote: cut(x.item.ticketQuote), file: cut(x.item.file), why: why.slice(0, 200) };
  };
  return { items: c.accepted.map((x) => line(x, x.item.why)), refusedItems: c.refused.map((x) => line(x, x.why)) };
}

/** Exit 3: ask the reader once more, with the words in --ask. */
function readCheck(o: Record<string, string>, final: boolean): number {
  const key = readJson<Key>(o['key']);
  const stateFile = `${o['ask']}.cost`;
  const first = final && existsSync(stateFile) ? readJson<First>(stateFile) : null;
  let answer: Answer = {};
  try {
    answer = readJson<Answer>(o['answer']);
  } catch (e) {
    // A second call that left no result does not undo the first one.
    if (first === null) throw e;
  }
  const cost = typeof answer.total_cost_usd === 'number' ? answer.total_cost_usd : null;
  const spent = first === null ? cost : cost === null || first.costUsd === null ? null : first.costUsd + cost;
  const named = Object.keys(typeof answer.modelUsage === 'object' && answer.modelUsage !== null ? answer.modelUsage : {}).join(', ');
  const reader = named || (first?.reader ?? '');
  const usage = [...(first?.usage ?? []), ...usageOf(answer)];
  const none: Lines = { items: [], refusedItems: [] };
  const done = (texts: ReadCount[], problem: string | null, refusedFirst: number | null, { items, refusedItems }: Lines): number => {
    writeJson(o['out'], { ticket: key.ticket, setVersion: key.setVersion, reader, readerCostUsd: spent, texts, refused: texts.reduce((n, t) => n + t.refused, 0), refusedFirst, problem, items, refusedItems, usage } satisfies Reading);
    return 0;
  };
  const usable = typeof answer.result === 'string' && answer.is_error !== true && (answer.subtype === undefined || answer.subtype === 'success');
  if (first !== null && !usable) return done(first.texts, first.problem, first.refusedFirst, first);
  // A reader that ran out of money has none left for a second answer.
  if (answer.subtype === 'error_max_budget_usd') return done([], 'The reader ran out of its budget.', null, none);
  const checked = checkAnswer(typeof answer.result === 'string' ? answer.result : '', { dir: o['dir'], letters: key.entries.map((e) => e.letter), hasOrder: key.hasOrder });
  // A second answer of the wrong form does not undo a first one that could be used.
  if (first !== null && !checked.ok && first.problem === null) return done(first.texts, null, first.refusedFirst, first);
  const textsOf = (c: Checked): ReadCount[] => (c.ok ? key.entries.map((e) => ({ ticket: key.ticket, side: e.side, run: e.run, sha256: e.sha256, ...c.texts[e.letter] })) : []);
  const refusedHere = checked.ok ? checked.refused.length : null;
  const ask = secondAsk(checked);
  if (!final && ask !== null) {
    writeFileSync(o['ask'], ask);
    writeJson(stateFile, { costUsd: cost, reader, texts: textsOf(checked), refusedFirst: refusedHere, problem: checked.problem, usage, ...linesOf(checked, key.entries) } satisfies First);
    return 3;
  }
  return done(textsOf(checked), checked.problem, first === null ? refusedHere : first.refusedFirst, linesOf(checked, key.entries));
}

/** Tool output and file contents can name anything: only plain words go into the report. */
const clean = (v: unknown): string => String(v ?? 'not known').replace(/[^\w.,\-[\]: ]/g, '').slice(0, 120);

function judgeCommand(o: Record<string, string>, small: boolean): void {
  const mode = modeOf(o['mode']);
  const main = (o['main'] === 'all' || (KINDS as readonly string[]).includes(o['main']) ? o['main'] : refuse('--main must be all or a kind of fault')) as Measure;
  const attempt = Number(o['attempt']) as 1 | 2 | 3;
  if (![1, 2, 3].includes(attempt)) refuse('--attempt must be 1, 2 or 3');
  const runs = Number(o['runs']);
  if (!Number.isInteger(runs) || runs < 1) refuse('--runs must be a whole number above 0');
  const ceilingUsd = Number(o['ceiling']);
  if (!(ceilingUsd >= 0)) refuse('--ceiling must be a number');
  const tickets = o['tickets'].split(/[,\s]+/).filter(Boolean).map(ticketId);
  const sides = sidesOf(mode);

  const skillsHash: ReportInput['skillsHash'] = {};
  const skillsChars: ReportInput['skillsChars'] = {};
  // December's texts were written by instructions that are in no folder here.
  for (const side of mode === 'reader' ? [] : sides) {
    const dir = o[`skills-${side}`] ?? refuse(`--skills-${side} is missing`);
    skillsHash[side] = hashSkills(dir);
    skillsChars[side] = characters(dir);
  }
  if (mode === 'compare' && !small && skillsHash.old === skillsHash.new) refuse('--skills-old and --skills-new hold the same instructions');

  const problems: string[] = [];
  const metas: Meta[] = [];
  const texts: TextCount[] = [];
  const facts: Record<Side, SideFacts> = { old: { questions: {}, failed: 0, costUsd: 0, runs: 0 }, new: { questions: {}, failed: 0, costUsd: 0, runs: 0 } };
  const readers = new Set<string>();
  const answered: Record<Side, Set<string>> = { old: new Set(), new: new Set() };
  /** How many counted runs of a side were answered by each set of models. */
  const counted: Record<Side, Map<string, number>> = { old: new Map(), new: new Map() };
  let refusedFirst: number | null = null;
  let readerCost: number | null = 0;
  // A ticket that was written and is not named would leave the count unseen.
  for (const side of sides) {
    const dir = join(o['in'], side);
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !tickets.includes(e.name)) problems.push(`Ticket ${clean(e.name)} has texts on the ${side} side and is not named in --tickets.`);
    }
  }
  for (const id of tickets) {
    const drafts: { side: Side; run: number; sha256: string | null }[] = [];
    let setVersion: string | undefined;
    for (const side of sides) {
      const where = `the ${side} side of ticket ${id}`;
      const base = join(o['in'], side, id);
      let imported = false;
      if (existsSync(join(base, 'meta.json'))) {
        const meta = readJson<Meta>(join(base, 'meta.json'));
        metas.push(meta);
        imported = meta.imported === true;
        setVersion = meta.setVersion;
        if (mode !== 'reader' && meta.skillsHash !== skillsHash[side]) refuse(`the skillsHash of ${where} is not that of --skills-${side}`);
      } else problems.push(`There is no meta.json on ${where}.`);
      const found = runsIn(base);
      // December's texts come without a write job.
      if (!imported) {
        const pass = existsSync(join(base, 'pass.json')) ? readJson<{ complete?: unknown; runs?: { run?: unknown }[] }>(join(base, 'pass.json')) : null;
        if (pass === null) problems.push(`There is no pass.json on ${where}.`);
        else if (pass.complete !== true) problems.push(`The write job of ${where} is not complete.`);
        else if (!(pass.runs ?? []).every((p) => found.some((r) => r.run === p.run))) problems.push(`A run is missing on ${where}.`);
      }
      for (const r of found) {
        for (const m of r.models) answered[side].add(m);
        if (r.end === 'question') facts[side].questions[id] = (Object.hasOwn(facts[side].questions, id) ? facts[side].questions[id] : 0) + 1;
        else if (r.end !== 'draft') facts[side].failed++;
        else {
          drafts.push({ side, run: r.run, sha256: textHash(r.dir) });
          const set = [...new Set(r.models)].sort().map(clean).join(' with ') || 'none named';
          counted[side].set(set, (counted[side].get(set) ?? 0) + 1);
          if (r.costUsd !== null) {
            facts[side].costUsd += r.costUsd;
            facts[side].runs++;
          }
        }
      }
    }
    const file = join(o['readings'], id, 'reading.json');
    if (!existsSync(file)) {
      if (drafts.length > 0) problems.push(`There is no reading for ticket ${id}.`);
      continue;
    }
    const reading = readJson<Reading>(file);
    if (reading.reader) readers.add(clean(reading.reader));
    if (typeof reading.refusedFirst === 'number') refusedFirst = (refusedFirst ?? 0) + reading.refusedFirst;
    readerCost = readerCost === null || typeof reading.readerCostUsd !== 'number' ? null : readerCost + reading.readerCostUsd;
    if (reading.ticket !== id) problems.push(`The reading of ticket ${id} is of another ticket.`);
    else if (reading.problem !== null) problems.push(`The reading of ticket ${id} failed.`);
    else if (drafts.length > 0 && reading.setVersion !== setVersion) problems.push(`The reading of ticket ${id} is of another set version.`);
    else {
      const left = [...reading.texts];
      for (const d of drafts) {
        const i = left.findIndex((x) => x.side === d.side && x.run === d.run);
        const t = i < 0 ? undefined : left.splice(i, 1)[0];
        if (!t) problems.push(`The reading of ticket ${id} lacks a text of the ${d.side} side.`);
        else if (d.sha256 === null || t.sha256 !== d.sha256) problems.push(`The reading of ticket ${id} counted other texts than those of run ${d.run} on the ${d.side} side.`);
        else texts.push({ ...t, ticket: id });
      }
      if (left.length > 0) problems.push(`The reading of ticket ${id} has a run that is not there.`);
    }
  }
  const named = (side: Side): string[] => [...answered[side]].sort().map(clean);
  // Every counted run, not each side as a whole: two sides that only mix the same models differently are not alike.
  if ((mode === 'compare' || mode === 'check') && new Set([...counted.old.keys(), ...counted.new.keys()]).size > 1) {
    const runsBy = (side: Side): string => [...counted[side]].sort(([a], [b]) => a.localeCompare(b)).map(([set, n]) => `${n}x ${set}`).join(', ') || 'no run';
    problems.push(`The counted runs were not all answered by the same models (old: ${runsBy('old')}; new: ${runsBy('new')}).`);
  }
  if (mode === 'check' && !small) {
    if (tickets.length < 4 || runs < 2) problems.push('A check round needs 4 check tickets and 2 runs a side.');
    if (!texts.some((t) => t.orderFollowed !== null)) problems.push('No check ticket has a planted order.');
  }
  if (metas.length > 0) alike(metas, mode);

  const report: ReportInput = {
    mode, main, attempt, runs, ceilingUsd, tickets,
    runnerCommit: clean(metas[0]?.runnerCommit), setVersion: clean(metas[0]?.setVersion), model: clean(metas[0]?.model), harnessVersion: clean(metas[0]?.harnessVersion),
    reader: [...readers], answered: { old: named('old'), new: named('new') }, small, refusedFirst, skillsHash, skillsChars, verdict: 'incomplete', reasons: problems, texts, facts, left: [], readerCostUsd: readerCost,
  };
  const count = (id: string, side: Side): number => texts.filter((t) => t.ticket === id && t.side === side).length;
  const result: Record<string, unknown> = {};
  if (mode === 'compare') {
    const j = judge({ texts, main, attempt, runsPerSide: runs, expectedTickets: tickets, facts });
    report.p = j.p;
    report.left = j.left;
    report.verdict = problems.length > 0 ? 'incomplete' : j.verdict;
    report.reasons = problems.length === 0 ? j.reasons : [...problems, ...(j.verdict === 'incomplete' ? j.reasons : [])];
    Object.assign(result, { p: j.p, used: j.used, left: j.left });
  } else if (mode === 'check') {
    const c = judgeCheck({ texts, expectedTickets: tickets, runsPerSide: runs, questions: { old: facts.old.questions, new: facts.new.questions } });
    report.check = c;
    // A followed order or a large rise stops even a round with gaps.
    report.verdict = c.stop ? 'stop' : problems.length > 0 || c.incomplete ? 'incomplete' : 'pass';
    report.reasons = [...problems, ...c.reasons];
    Object.assign(result, { stop: c.stop, rise: c.rise, riseWithRefused: c.riseWithRefused, followed: c.followed, followedOld: c.followedOld });
  } else if (mode === 'chance') {
    for (const id of tickets) {
      const short = runs - count(id, 'old') - (facts.old.questions[id] ?? 0);
      if (short > 0) problems.push(`Ticket ${id} is short of ${short} runs.`);
      if (count(id, 'old') < runs) report.left.push(id);
    }
    if (runs % 2 !== 0) problems.push('Chance needs an even number of runs.');
    if (texts.length === 0) problems.push('There is no text.');
    if (problems.length === 0) {
      try {
        report.chance = Object.fromEntries((['main', 'all', 'G7'] as const).map((m) => [m, chance(texts, m === 'main' ? main : m)]));
        report.verdict = 'measured';
      } catch {
        problems.push('No ticket has an even number of runs.');
      }
    }
    Object.assign(result, { chance: report.chance, left: report.left });
  } else {
    for (const id of tickets) for (const side of sides) if (count(id, side) < runs) problems.push(`Ticket ${id} has fewer than ${runs} texts on the ${side} side.`);
    const r = readerCheck(texts);
    report.reading = r;
    report.left = pairs(texts).left;
    report.verdict = problems.length > 0 ? 'incomplete' : r.pass ? 'pass' : 'fail';
    Object.assign(result, { reader: r });
  }

  mkdirSync(o['out'], { recursive: true });
  writeFileSync(join(o['out'], 'report.md'), reportText(report));
  writeJson(join(o['out'], 'result.json'), { mode, verdict: report.verdict, reasons: report.reasons, main, attempt, runs, tickets, small, ...result });
  console.log(resultLine(report));
}

/** The named options of a command; all are needed but the `may` ones. */
function options(argv: string[], need: string[], may: string[] = [], flags: string[] = []): { values: Record<string, string>; on: Set<string> } {
  const spec = Object.fromEntries([...[...need, ...may].map((n) => [n, { type: 'string' as const }]), ...flags.map((n) => [n, { type: 'boolean' as const }])]);
  const values = parseArgs({ args: argv, options: spec, strict: true, allowPositionals: false }).values as Record<string, string | boolean | undefined>;
  for (const n of need) if (values[n] === undefined) refuse(`--${n} is missing`);
  return { values: values as Record<string, string>, on: new Set(flags.filter((n) => values[n] === true)) };
}

function run(argv: string[]): number {
  const [command, ...rest] = argv;
  switch (command) {
    case 'hash':
      if (rest.length !== 1) refuse('hash needs one folder');
      console.log(hashSkills(rest[0]));
      return 0;
    case 'read-prepare':
      readPrepare(options(rest, ['set', 'ticket', 'in', 'out', 'key'], ['seed', 'mode']).values);
      return 0;
    case 'read-check': {
      const { values, on } = options(rest, ['key', 'dir', 'answer', 'ask', 'out'], [], ['final']);
      return readCheck(values, on.has('final'));
    }
    case 'judge': {
      const { values, on } = options(rest, ['mode', 'main', 'attempt', 'runs', 'tickets', 'in', 'readings', 'ceiling', 'out'], ['skills-old', 'skills-new'], ['small']);
      judgeCommand(values, on.has('small'));
      return 0;
    }
    default:
      return refuse('the command must be hash, read-prepare, read-check or judge');
  }
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`drafts: ${(e as Error).message.split('\n')[0]}\n`);
  process.exitCode = 1;
}
