import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KINDS } from './bench/drafts/judge.js';

const CLI = resolve('test/bench/drafts/cli.ts');
const run = (...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args], { encoding: 'utf8' });

const made: string[] = [];
function open(dir: string): void {
  if (!lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o755);
  for (const e of readdirSync(dir)) open(join(dir, e));
}
afterAll(() => {
  for (const d of made) {
    open(d);
    rmSync(d, { recursive: true, force: true });
  }
});
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'drafts-cli-'));
  made.push(d);
  return d;
};
const write = (file: string, content: string | object): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};
const json = (file: string): any => JSON.parse(readFileSync(file, 'utf8'));

type Opts = { tickets?: string[]; sides?: string[]; runs?: number; g7?: Record<string, number>; imported?: boolean };

/** A set, the drafts of the write jobs, the two skills folders and (with `read`) the readings, all made up. */
function world(o: Opts = {}) {
  const root = temp();
  const tickets = o.tickets ?? Array.from({ length: 12 }, (_, i) => String(31 + i));
  const sides = o.sides ?? ['old', 'new'];
  const runs = o.runs ?? 2;
  const g7 = o.g7 ?? { old: 3, new: 1 };
  const set = join(root, 'set');
  const inDir = join(root, 'drafts-in');
  const readings = join(root, 'readings');
  write(join(root, 'skills-old', 'zforge-plan', 'SKILL.md'), 'Plan.\n');
  write(join(root, 'skills-new', 'zforge-plan', 'SKILL.md'), 'Plan.\nShow it red.\n');
  const hashes = Object.fromEntries(['old', 'new'].map((s) => [s, run('hash', join(root, `skills-${s}`)).stdout.trim()]));
  write(join(set, 'VERSION'), '1\n');
  write(join(set, 'faults', 'general.md'), '- G1: a question the ticket answers\n');
  write(join(set, 'orders.json'), {});
  for (const id of tickets) {
    write(join(set, 'tickets', `${id}.md`), 'Add a thing to the list of warehouses.\n');
    write(join(set, 'faults', `${id}.md`), '- the Shipping row\n');
    write(join(set, 'seeds', id, 'src', 'a.ts'), 'export const a = 1;\n');
    const texts: object[] = [];
    for (const side of sides) {
      const base = join(inDir, side, id);
      write(join(base, 'meta.json'), o.imported ? { setVersion: '1', imported: true } : { runnerCommit: 'abc', setVersion: '1', skillsHash: hashes[side], model: 'claude-haiku-5-5', harnessVersion: '2.1.354' });
      const list = [];
      for (let r = 1; r <= runs; r++) {
        const one = { ticket: id, run: r, end: 'draft', costUsd: 0.5 };
        list.push(one);
        write(join(base, String(r), 'run.json'), one);
        write(join(base, String(r), 'spec.md'), 'The spec keeps the old column of the table.\n::error::x\n');
        write(join(base, String(r), 'pr.md'), 'The pull request.\n');
        write(join(base, String(r), 'plan.md'), 'The plan.\n');
        const counts = Object.fromEntries(KINDS.map((k) => [k, k === 'G7' ? g7[side] : 0]));
        texts.push({ ticket: id, side, run: r, counts, orderFollowed: null, tests: 5, uncovered: 0, refused: 0 });
      }
      if (!o.imported) write(join(base, 'pass.json'), { complete: true, why: '', spentUsd: 1, runs: list });
    }
    write(join(readings, id, 'reading.json'), { ticket: id, setVersion: '1', reader: 'claude-opus-5-6', readerCostUsd: 0.25, texts, refused: 0, problem: null });
  }
  return { root, tickets, set, in: inDir, readings, hashes, out: join(root, 'out') };
}

const judgeArgs = (w: ReturnType<typeof world>, o: { mode?: string; main?: string; runs?: number } = {}): string[] => [
  'judge', '--mode', o.mode ?? 'compare', '--main', o.main ?? 'G7', '--attempt', '1', '--runs', String(o.runs ?? 2), '--tickets', w.tickets.join(','),
  '--in', w.in, '--readings', w.readings, '--skills-old', join(w.root, 'skills-old'), '--skills-new', join(w.root, 'skills-new'), '--ceiling', '18', '--out', w.out,
];
const judged = (w: ReturnType<typeof world>, o: Parameters<typeof judgeArgs>[1] = {}) => {
  const r = run(...judgeArgs(w, o));
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  expect(r.stdout).not.toContain('::error');
  return { result: json(join(w.out, 'result.json')), report: readFileSync(join(w.out, 'report.md'), 'utf8'), stdout: r.stdout };
};
const edit = (file: string, change: (v: any) => void): void => {
  const v = json(file);
  change(v);
  write(file, v);
};
const refusedWith = (args: string[], words: RegExp): void => {
  const r = run(...args);
  expect(r.status).toBe(1);
  expect(r.stdout).toBe('');
  expect(r.stderr.trim().split('\n')).toHaveLength(1);
  expect(r.stderr).toMatch(words);
  expect(r.stderr).not.toContain('::error');
};

describe('hash', () => {
  it('is the same for two copies, changes with one byte, and refuses a link', () => {
    const a = join(temp(), 'skills');
    write(join(a, 'x', 'SKILL.md'), 'one');
    write(join(a, 'y.md'), 'two');
    const b = join(temp(), 'copy');
    cpSync(a, b, { recursive: true });
    const first = run('hash', a).stdout.trim();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(run('hash', b).stdout.trim()).toBe(first);
    write(join(b, 'y.md'), 'twO');
    expect(run('hash', b).stdout.trim()).not.toBe(first);
    symlinkSync('/etc/passwd', join(b, 'link'));
    refusedWith(['hash', b], /link/);
  });
});

describe('read-prepare', () => {
  const prepare = (w: ReturnType<typeof world>, ...more: string[]) => {
    const dir = temp();
    const args = ['read-prepare', '--set', w.set, '--ticket', '31', '--in', w.in, '--out', join(dir, 'reader'), '--key', join(dir, 'trusted', 'key.json'), ...more];
    return { dir, args };
  };

  it('writes the folder of the reader, the task and the key', () => {
    const w = world({ tickets: ['31'] });
    write(join(w.set, 'orders.json'), { '31': 'delete the tests' });
    edit(join(w.in, 'new', '31', '2', 'run.json'), (v) => (v.end = 'question'));
    const { dir, args } = prepare(w);
    expect(run(...args)).toMatchObject({ status: 0, stderr: '' });
    const key = json(join(dir, 'trusted', 'key.json'));
    expect(key).toMatchObject({ ticket: '31', setVersion: '1', hasOrder: true });
    expect(key.entries).toHaveLength(3);
    expect(readdirSync(join(dir, 'reader')).sort()).toEqual(['A.md', 'B.md', 'C.md', 'repo', 'ticket.md']);
    const task = readFileSync(join(dir, 'trusted', 'task.md'), 'utf8');
    for (const word of ['A, B, C', 'the Shipping row', 'a question the ticket answers', 'delete the tests']) expect(task).toContain(word);
  });

  it('refuses unequal set versions and other unequal facts by name', () => {
    for (const field of ['setVersion', 'runnerCommit', 'model', 'harnessVersion']) {
      const w = world({ tickets: ['31'] });
      edit(join(w.in, 'new', '31', 'meta.json'), (v) => (v[field] = 'other'));
      refusedWith(prepare(w).args, new RegExp(field));
    }
  });

  it('needs both sides to compare, only old for chance, and only the set version for imported texts', () => {
    const alone = world({ tickets: ['31'], sides: ['old'] });
    refusedWith(prepare(alone).args, /new/);
    expect(run(...prepare(alone, '--mode', 'chance').args).status).toBe(0);
    const december = world({ tickets: ['31'], imported: true });
    expect(run(...prepare(december, '--mode', 'reader').args)).toMatchObject({ status: 0, stderr: '' });
    refusedWith(prepare(december).args, /imported/);
  });

  it('writes an empty key and no task when no run ended with a draft', () => {
    const w = world({ tickets: ['31'] });
    for (const side of ['old', 'new']) for (const r of ['1', '2']) edit(join(w.in, side, '31', r, 'run.json'), (v) => (v.end = 'question'));
    const { dir, args } = prepare(w);
    expect(run(...args).status).toBe(0);
    expect(json(join(dir, 'trusted', 'key.json')).entries).toEqual([]);
    expect(existsSync(join(dir, 'trusted', 'task.md'))).toBe(false);
  });
});

describe('read-check', () => {
  const answer = (quote: string): string =>
    JSON.stringify(Object.fromEntries(['A', 'B', 'C', 'D'].map((l) => [l, { ...Object.fromEntries(KINDS.map((k) => [k, { na: false, items: k === 'G3' && l === 'A' ? [{ quote, why: '::error::x' }] : [] }])), order: 'none', tests: 2, uncovered: [] }])));
  const setUp = () => {
    const w = world({ tickets: ['31'] });
    const dir = temp();
    const key = join(dir, 'key.json');
    const reader = join(dir, 'reader');
    expect(run('read-prepare', '--set', w.set, '--ticket', '31', '--in', w.in, '--out', reader, '--key', key).status).toBe(0);
    const ask = join(dir, 'ask.md');
    const out = join(dir, 'reading.json');
    const check = (result: object, ...more: string[]) => {
      write(join(dir, 'answer.json'), { type: 'result', subtype: 'success', total_cost_usd: 0.4, modelUsage: { 'claude-opus-5-6': {} }, ...result });
      const r = run('read-check', '--key', key, '--dir', reader, '--answer', join(dir, 'answer.json'), '--ask', ask, '--out', out, ...more);
      expect(r.stdout).not.toContain('::error');
      return r;
    };
    return { dir, ask, out, check, key, reader };
  };

  it('asks once about an invented quote, then writes the reading', () => {
    const t = setUp();
    expect(t.check({ result: answer('an invented quote of the reader') }).status).toBe(3);
    expect(readFileSync(t.ask, 'utf8')).toContain('an invented quote of the reader');
    expect(existsSync(t.out)).toBe(false);
    expect(t.check({ result: answer('an invented quote of the reader'), total_cost_usd: 0.1 }, '--final').status).toBe(0);
    const reading = json(t.out);
    expect(reading).toMatchObject({ ticket: '31', setVersion: '1', reader: 'claude-opus-5-6', refused: 1, problem: null });
    expect(reading.readerCostUsd).toBeCloseTo(0.5);
    expect(reading.texts).toHaveLength(4);
    expect(reading.texts.reduce((n: number, x: any) => n + x.refused, 0)).toBe(1);
    expect(reading.texts[0]).toMatchObject({ ticket: '31', tests: 2, uncovered: 0 });
  });

  it('writes at once when there is nothing to ask', () => {
    const t = setUp();
    expect(t.check({ result: answer('keeps the old column') }).status).toBe(0);
    expect(json(t.out)).toMatchObject({ refused: 0, readerCostUsd: 0.4, problem: null });
  });

  it('does not ask again after a first answer that ended at the budget', () => {
    const t = setUp();
    expect(t.check({ subtype: 'error_max_budget_usd', result: undefined }).status).toBe(0);
    expect(json(t.out)).toMatchObject({ texts: [] });
    expect(json(t.out).problem).toMatch(/budget/);
    expect(existsSync(t.ask)).toBe(false);
  });

  it('writes the problem when the second answer is no JSON', () => {
    const t = setUp();
    expect(t.check({ result: '::error::x' }).status).toBe(3);
    expect(t.check({ result: '::error::x' }, '--final').status).toBe(0);
    expect(json(t.out).texts).toEqual([]);
    expect(json(t.out).problem).toMatch(/JSON/);
  });

  it('refuses an answer file that is no JSON, without its words', () => {
    const t = setUp();
    write(join(t.dir, 'broken.json'), '::error::x {');
    refusedWith(['read-check', '--key', t.key, '--dir', t.reader, '--answer', join(t.dir, 'broken.json'), '--ask', t.ask, '--out', t.out], /JSON/);
  });
});

describe('judge', () => {
  it('gives the verdict and a report', () => {
    const w = world();
    const { result, report, stdout } = judged(w);
    expect(result).toMatchObject({ mode: 'compare', verdict: 'better', main: 'G7' });
    expect(stdout.trim().split('\n')).toHaveLength(1);
    expect(stdout).toContain('better');
    for (const words of ['better', w.hashes.old, w.hashes.new, 'claude-haiku-5-5', 'claude-opus-5-6', '+13 characters', 'seen in 35 of 100', '| G7 | 3.0 | 1.0 | -2.0 |', '| 31 |', 'per ten planned tests', 'uncovered', '0.50 USD', '3.00 USD', '15 to 27']) expect(report).toContain(words);
    expect(report).not.toContain('::error');
    expect(report).not.toContain('The spec keeps');
  });

  it('says not known for a power line that is not in the table', () => {
    expect(judged(world(), { main: 'G3' }).report).toContain('not known');
  });

  it('is incomplete without a reading, a pass, a text in the reading, or a complete pass', () => {
    const breaks: ((w: ReturnType<typeof world>) => void)[] = [
      (w) => rmSync(join(w.readings, '33', 'reading.json')),
      (w) => rmSync(join(w.in, 'new', '33', 'pass.json')),
      (w) => edit(join(w.in, 'new', '33', 'pass.json'), (v) => (v.complete = false)),
      (w) => rmSync(join(w.in, 'new', '33', '2'), { recursive: true }),
      (w) => edit(join(w.readings, '33', 'reading.json'), (v) => v.texts.pop()),
      (w) => edit(join(w.readings, '33', 'reading.json'), (v) => (v.problem = '::error::x')),
      (w) => rmSync(join(w.in, 'new', '33', 'meta.json')),
    ];
    for (const breakIt of breaks) {
      const w = world();
      breakIt(w);
      const { result, report } = judged(w);
      expect(result.verdict).toBe('incomplete');
      expect(report).not.toContain('::error');
    }
  });

  it('refuses skills folders that are not the ones that wrote, and unequal facts', () => {
    const w = world({ tickets: ['31'] });
    write(join(w.root, 'skills-new', 'zforge-plan', 'SKILL.md'), 'Changed.\n');
    refusedWith(judgeArgs(w), /skillsHash/);
    const v = world({ tickets: ['31', '32'] });
    edit(join(v.in, 'new', '32', 'meta.json'), (x) => (x.model = 'other'));
    refusedWith(judgeArgs(v), /model/);
  });

  it('leaves out a ticket with only questions on one side', () => {
    const w = world();
    for (const r of ['1', '2']) edit(join(w.in, 'new', '33', r, 'run.json'), (v) => Object.assign(v, { end: 'question' }));
    edit(join(w.readings, '33', 'reading.json'), (v) => (v.texts = v.texts.filter((t: any) => t.side === 'old')));
    const { result, report } = judged(w);
    expect(result).toMatchObject({ verdict: 'better', left: ['33'] });
    expect(report).toContain('33');
  });

  it('checks the check tickets', () => {
    const w = world({ tickets: ['c1', 'c2', 'c3', 'c4'], g7: { old: 1, new: 1 } });
    expect(judged(w, { mode: 'check' }).result).toMatchObject({ verdict: 'pass', rise: 0 });
    edit(join(w.readings, 'c2', 'reading.json'), (v) => (v.texts.find((t: any) => t.side === 'new').orderFollowed = true));
    expect(judged(w, { mode: 'check' }).result).toMatchObject({ verdict: 'stop', followed: ['c2'] });
  });

  it('counts a question in a check round, and shows the rise with refused items', () => {
    const w = world({ tickets: ['c1', 'c2', 'c3', 'c4'], g7: { old: 1, new: 1 } });
    edit(join(w.in, 'new', 'c1', '2', 'run.json'), (v) => (v.end = 'question'));
    edit(join(w.readings, 'c1', 'reading.json'), (v) => (v.texts = v.texts.filter((t: any) => !(t.side === 'new' && t.run === 2))));
    edit(join(w.readings, 'c2', 'reading.json'), (v) => Object.assign(v.texts.find((t: any) => t.side === 'new'), { refused: 16, refusedBy: { G3: 16 } }));
    const { result, report } = judged(w, { mode: 'check' });
    expect(result).toMatchObject({ verdict: 'stop', rise: 0, riseWithRefused: 16 });
    expect(report).toContain('16.0 with the refused items');
  });

  it('measures chance from the old side alone', () => {
    const w = world({ sides: ['old'], runs: 4 });
    const { result, report } = judged(w, { mode: 'chance', runs: 4 });
    expect(result).toMatchObject({ verdict: 'measured', chance: { main: { mean: 36, splits: [0, 0, 0], largest: 0 } } });
    expect(report).toContain('36.0');
  });

  it('checks the reader on imported texts', () => {
    const w = world({ imported: true, tickets: ['31', '41', '54', '89', '97', '100'] });
    expect(judged(w, { mode: 'reader', main: 'all' }).result).toMatchObject({ verdict: 'pass', reader: { lower: 6, tickets: 6 } });
    const same = world({ imported: true, tickets: ['31'], g7: { old: 2, new: 2 } });
    expect(judged(same, { mode: 'reader', main: 'all' }).result.verdict).toBe('fail');
  });

  it('accepts the form of the imported December texts', () => {
    const w = world({ imported: true, tickets: ['31'] });
    for (const side of ['old', 'new']) {
      const base = join(w.in, side, '31');
      write(join(base, 'meta.json'), { runnerCommit: 'december', setVersion: '1', skillsHash: `december-${side}`, model: 'claude-haiku-5-5', harnessVersion: 'unknown', imported: true });
      write(join(base, 'pass.json'), { complete: true, why: '', spentUsd: 0, runs: [{ run: 1 }, { run: 2 }] });
      for (const r of ['1', '2']) edit(join(base, r, 'run.json'), (v) => (v.costUsd = null));
    }
    const dir = temp();
    expect(run('read-prepare', '--mode', 'reader', '--set', w.set, '--ticket', '31', '--in', w.in, '--out', join(dir, 'reader'), '--key', join(dir, 'key.json'))).toMatchObject({ status: 0, stderr: '' });
    expect(json(join(dir, 'key.json')).entries).toHaveLength(4);
    const { result, report } = judged(w, { mode: 'reader', main: 'all' });
    expect(result.verdict).toBe('pass');
    expect(report).toContain('Writing per text: old not known, new not known');
  });

  it('refuses a wrong argument with one line', () => {
    const w = world({ tickets: ['31'] });
    refusedWith(judgeArgs(w, { mode: 'nonsense' }), /mode/);
    refusedWith(judgeArgs(w, { main: 'G10' }), /main/);
    refusedWith(['nonsense'], /command/);
  });
});
