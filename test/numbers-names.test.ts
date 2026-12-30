import { describe, expect, it } from 'vitest';
import { goesFirst, highestStart, planNumbers, readNumbered, replaceNames, unsupported, type NumberPlan, type NumberRule, type Numbered } from '../src/numbers/names.js';

const rule = (files: string[], afterDeploy: NumberRule['afterDeploy'] = 'ask'): NumberRule => ({ files, afterDeploy });
const rules = [rule(['migrations/*.sql', 'db/*.sql'])];
const n = (path: string, r: readonly NumberRule[] = rules): Numbered => {
  const read = readNumbered(path, r);
  if (read === null) throw new Error(`not numbered: ${path}`);
  return read;
};
const sql = (name: string): Numbered => n(`migrations/${name}`);

describe('readNumbered and unsupported', () => {
  it('reads the number at the start of the name, also after a single V', () => {
    expect(sql('017_add_tax.sql')).toEqual({ path: 'migrations/017_add_tax.sql', folder: 'migrations', prefix: '', digits: '017', number: 17, rest: '_add_tax.sql', afterDeploy: 'ask' });
    expect(sql('V17__add_tax.sql')).toMatchObject({ prefix: 'V', digits: '17', number: 17, rest: '__add_tax.sql' });
    expect(n('001.sql', [rule(['*.sql'])])).toMatchObject({ folder: '', number: 1, rest: '.sql' });
  });

  it.each(['V1.2__x.sql', 'V1_2__x.sql', '1234567890123456_x.sql', '2024_01_15__x.sql', '017.5_x.sql'])('%s is not supported', (name) => {
    expect(readNumbered(`migrations/${name}`, rules)).toBeNull();
    expect(unsupported(`migrations/${name}`, rules)).toBe(true);
  });

  it.each(['2024_01_15_add.sql', '2024-01-15-add.sql', '2024.01.15.sql', '2024-01-15.sql', 'V2024-01-15__add.sql'])('%s begins with a date in parts: not supported', (name) => {
    expect(readNumbered(`migrations/${name}`, rules)).toBeNull();
    expect(unsupported(`migrations/${name}`, rules)).toBe(true);
  });

  it.each(['2024-01-add.sql', '2024-add.sql', '2024_01_155.sql', '20240115_add.sql'])('%s is an ordinary number', (name) => {
    expect(readNumbered(`migrations/${name}`, rules)).not.toBeNull();
  });

  it.each(['R__view.sql', 'v17__x.sql', 'x_017.sql'])('%s has no number and is not complained about', (name) => {
    expect(readNumbered(`migrations/${name}`, rules)).toBeNull();
    expect(unsupported(`migrations/${name}`, rules)).toBe(false);
  });

  it('reads nothing outside the rules, and nothing without rules', () => {
    for (const [p, r] of [['src/017_x.sql', rules], ['migrations/017_x.sql', []], ['migrations/V1.2__x.sql', []]] as const) {
      expect(readNumbered(p, r)).toBeNull();
      expect(unsupported(p, r)).toBe(false);
    }
  });

  it('takes 15 digits, ignores the case of the pattern, and lets the first matching rule decide', () => {
    expect(sql('123456789012345_x.sql').number).toBe(123456789012345);
    expect(n('Migrations/1_x.SQL').number).toBe(1);
    const two = [rule(['migrations/a*/*'], 'renumber'), rule(['migrations/**'])];
    expect(n('migrations/a/1_x.sql', two).afterDeploy).toBe('renumber');
    expect(n('migrations/b/1_x.sql', two).afterDeploy).toBe('ask');
  });

  it('gives a rule in two folders two folders', () => {
    const r = [rule(['services/*/migrations/*.sql'])];
    expect([n('services/a/migrations/1_x.sql', r).folder, n('services/b/migrations/1_x.sql', r).folder]).toEqual(['services/a/migrations', 'services/b/migrations']);
  });

  it('reads a long hostile name in no time', () => {
    const name = `migrations/${'1'.repeat(100_000)}\n${'_1'.repeat(100_000)}`;
    const versions = `migrations/1${'_1'.repeat(100_000)}_x`;
    const start = Date.now();
    expect(readNumbered(name, rules)).toBeNull();
    readNumbered(versions, rules);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

type Opts = Parameters<typeof planNumbers>[0];
const opts = (o: Partial<Opts>): Opts => {
  const own = o.own ?? [];
  const main = o.main ?? [];
  return { own, main, others: [], deployed: new Set(), yes: false, taken: [...own, ...main].map((f) => f.path), ...o };
};
const plan = (o: Partial<Opts>): NumberPlan => planNumbers(opts(o));
const moves = (p: NumberPlan): string[] => (p.kind === 'rename' ? p.renames.map((r) => `${r.from.split('/').pop()} ${r.to.split('/').pop()}`) : [p.kind]);

describe('planNumbers', () => {
  it('leaves a free number alone', () => {
    expect(plan({ own: [sql('018_b.sql')], main: [sql('017_a.sql')] })).toEqual({ kind: 'free' });
    expect(plan({})).toEqual({ kind: 'free' });
  });

  it('gives a taken number the next one', () => {
    expect(plan({ own: [sql('017_b.sql')], main: [sql('017_a.sql')] })).toEqual({
      kind: 'rename', renames: [{ from: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }], starts: { migrations: 18 },
    });
  });

  it('gives late numbers new ones in their old order', () => {
    expect(moves(plan({ own: [sql('018_c.sql'), sql('017_b.sql')], main: [sql('019_a.sql')] }))).toEqual(['017_b.sql 020_b.sql', '018_c.sql 021_c.sql']);
  });

  it('keeps a pair on one number', () => {
    expect(moves(plan({ own: [sql('017_x.up.sql'), sql('017_x.down.sql'), sql('018_y.sql')], main: [sql('017_a.sql')] })))
      .toEqual(['017_x.down.sql 018_x.down.sql', '017_x.up.sql 018_x.up.sql', '018_y.sql 019_y.sql']);
  });

  it('keeps the width, and grows it when the number does', () => {
    expect(moves(plan({ own: [sql('009_b.sql')], main: [sql('009_a.sql')] }))).toEqual(['009_b.sql 010_b.sql']);
    expect(moves(plan({ own: [sql('999_b.sql')], main: [sql('999_a.sql')] }))).toEqual(['999_b.sql 1000_b.sql']);
    expect(moves(plan({ own: [sql('V9__b.sql')], main: [sql('V9__a.sql')] }))).toEqual(['V9__b.sql V10__b.sql']);
  });

  it('counts each folder by itself', () => {
    expect(plan({ own: [sql('002_b.sql')], main: [n('db/002_a.sql'), n('db/040_a.sql'), sql('001_a.sql')] })).toEqual({ kind: 'free' });
    expect(plan({ own: [sql('001_b.sql'), n('db/040_b.sql')], main: [n('db/040_a.sql'), sql('001_a.sql')] })).toMatchObject({
      kind: 'rename', starts: { db: 41, migrations: 2 },
    });
  });

  it('counts the deployed files of other changes as taken, and not as late', () => {
    const others = [sql('018_o.sql')];
    expect(plan({ own: [sql('017_b.sql')], main: [sql('016_a.sql')], others })).toEqual({ kind: 'free' });
    expect(moves(plan({ own: [sql('018_b.sql')], main: [sql('016_a.sql')], others }))).toEqual(['018_b.sql 019_b.sql']);
  });

  it('asks before a deployed file moves', () => {
    const o = { own: [sql('017_b.sql')], main: [sql('018_a.sql')], deployed: new Set(['migrations/017_b.sql']) };
    expect(plan(o)).toEqual({ kind: 'ask', files: [{ path: 'migrations/017_b.sql', to: 'migrations/019_b.sql' }] });
    expect(moves(plan({ ...o, yes: true }))).toEqual(['017_b.sql 019_b.sql']);
    const renumber = [rule(['migrations/*.sql'], 'renumber')];
    expect(moves(plan({ ...o, own: [n('migrations/017_b.sql', renumber)] }))).toEqual(['017_b.sql 019_b.sql']);
  });

  const own = [sql('017_b.sql'), sql('019_c.sql')];
  it.each([
    ['a late file behind the offending one', { own, main: [sql('018_m.sql')], deployed: new Set(['migrations/017_b.sql', 'migrations/019_c.sql']) }],
    ['only the later one deployed', { own, main: [sql('019_m.sql')], deployed: new Set(['migrations/019_c.sql']) }],
    ['a second folder in order', { own: [sql('017_b.sql'), n('db/005_x.sql')], main: [sql('017_a.sql'), n('db/001_a.sql')], deployed: new Set(['migrations/017_b.sql', 'db/005_x.sql']) }],
    ['a deployed file before the taken one', { own: [sql('020_b.sql'), sql('021_c.sql')], main: [sql('019_a.sql')], others: [sql('021_o.sql')], deployed: new Set(['migrations/020_b.sql', 'migrations/021_c.sql']) }],
  ] as const)('the question names every deployed file that the yes renames: %s', (_, o) => {
    const asked = plan(o);
    const yes = plan({ ...o, yes: true });
    expect(asked.kind).toBe('ask');
    expect(yes.kind).toBe('rename');
    if (asked.kind !== 'ask' || yes.kind !== 'rename') return;
    expect(asked.files).toEqual(yes.renames.filter((r) => o.deployed.has(r.from)).map((r) => ({ path: r.from, to: r.to })));
  });

  it('a yes moves no deployed file of a folder where none is in the way', () => {
    const o = { own: [sql('020_b.sql'), sql('021_c.sql')], main: [sql('019_a.sql')], others: [sql('021_o.sql')], deployed: new Set(['migrations/020_b.sql']) };
    expect(moves(plan({ ...o, yes: true }))).toEqual(['021_c.sql 022_c.sql']);
  });

  it('renames nothing in any folder while one file needs a yes', () => {
    const p = plan({ own: [sql('017_b.sql'), n('db/001_b.sql')], main: [sql('017_a.sql'), n('db/001_a.sql')], deployed: new Set(['migrations/017_b.sql']) });
    expect(p).toEqual({ kind: 'ask', files: [{ path: 'migrations/017_b.sql', to: 'migrations/018_b.sql' }] });
  });

  it('gives only the second of two new numbers when the first was deployed and is in order', () => {
    const own = [sql('020_b.sql'), sql('021_c.sql')];
    const o = { own, main: [sql('019_a.sql')], others: [sql('021_o.sql')], deployed: new Set(['migrations/020_b.sql']) };
    expect(moves(plan(o))).toEqual(['021_c.sql 022_c.sql']);
  });

  it('keeps a pair together when one of it was deployed', () => {
    const o = { own: [sql('020_x.up.sql'), sql('020_x.down.sql'), sql('018_y.sql')], main: [sql('019_a.sql')], deployed: new Set(['migrations/020_x.up.sql']) };
    expect(moves(plan(o))).toEqual(['018_y.sql 021_y.sql']);
  });

  it('asks a person when a new name meets another path by case or form, or two new names meet', () => {
    const o = { own: [sql('017_Users.sql')], main: [sql('017_a.sql')] };
    const taken = ['migrations/017_Users.sql', 'migrations/017_a.sql'];
    expect(plan({ ...o, taken: [...taken, 'migrations/018_users.sql'] }).kind).toBe('problem');
    expect(plan({ ...o, taken: [...taken, 'Migrations/018_USERS.sql/readme'] }).kind).toBe('problem');
    expect(plan({ own: [sql('017_é.sql')], main: [sql('017_a.sql')], taken: [`migrations/018_${'é'.normalize('NFD')}.sql`] }).kind).toBe('problem');
    const two = plan({ own: [sql('017_u.sql'), sql('017_U.sql')], main: [sql('017_a.sql')] });
    expect(two).toMatchObject({ kind: 'problem', why: expect.stringContaining('018_') });
  });

  it('does not take the old name of a file that moves away as taken', () => {
    expect(moves(plan({ own: [sql('017_x.sql'), sql('018_x.sql')], main: [sql('017_a.sql')] }))).toEqual(['017_x.sql 018_x.sql', '018_x.sql 019_x.sql']);
  });

  it('asks a person when the next number has too many digits', () => {
    expect(plan({ own: [sql('999999999999999_b.sql')], main: [sql('999999999999999_a.sql')] }).kind).toBe('problem');
  });

  it('starts where it is told to, due or not', () => {
    const o = { own: [sql('017_b.sql')], main: [sql('016_a.sql')] };
    expect(plan({ ...o, starts: { migrations: 30 } })).toEqual({ kind: 'rename', renames: [{ from: 'migrations/017_b.sql', to: 'migrations/030_b.sql' }], starts: { migrations: 30 } });
    expect(plan({ ...o, starts: { migrations: 17 } })).toEqual({ kind: 'free' });
    expect(plan({ ...o, starts: { migrations: 30 }, deployed: new Set(['migrations/017_b.sql']) })).toEqual({ kind: 'free' });
  });

  it('takes a folder with the name of an object property as any other', () => {
    const r = [rule(['**/*.sql'])];
    const p = plan({ own: [n('constructor/1_b.sql', r)], main: [n('constructor/1_a.sql', r)], starts: {} });
    expect(p).toMatchObject({ kind: 'rename', starts: { constructor: 2 } });
  });
});

describe('highestStart', () => {
  it('is one above main, the others and the own files that stay', () => {
    const o = { own: [sql('030_b.sql'), sql('017_c.sql')], main: [sql('019_a.sql')], others: [sql('025_o.sql')], deployed: new Set<string>(), yes: false };
    expect(highestStart(o, 'migrations')).toBe(26);
    expect(highestStart({ ...o, deployed: new Set(['migrations/030_b.sql']) }, 'migrations')).toBe(31);
    expect(highestStart({ ...o, deployed: new Set(['migrations/030_b.sql']), yes: true }, 'migrations')).toBe(26);
    expect(highestStart(o, 'db')).toBe(1);
  });
});

describe('replaceNames', () => {
  const one = [{ from: 'migrations/017_add_tax.sql', to: 'migrations/018_add_tax.sql' }];

  it('replaces the file name, with and without its ending', () => {
    expect(replaceNames('run 017_add_tax.sql, then migrations/017_add_tax.sql and "017_add_tax".', one))
      .toBe('run 018_add_tax.sql, then migrations/018_add_tax.sql and "018_add_tax".');
    expect(replaceNames('./017_add_tax ../017_add_tax db/migrations/017_add_tax.sql', one)).toBe('./018_add_tax ../018_add_tax db/migrations/018_add_tax.sql');
    const up = [{ from: 'm/017_x.up.sql', to: 'm/018_x.up.sql' }];
    expect(replaceNames('017_x.up.sql 017_x.up 017_x', up)).toBe('018_x.up.sql 018_x.up 018_x');
  });

  it.each([
    '017_add_tax2', 'x017_add_tax', 'é017_add_tax', '017_add_tax-old', '017_add_tax_2.sql', '017_add_tax.md',
    'other/017_add_tax.sql', 'old_migrations/017_add_tax.sql', 'a.migrations/017_add_tax', '017', '017.sql',
  ])('leaves %s', (text) => {
    expect(replaceNames(`see ${text} here`, one)).toBe(`see ${text} here`);
  });

  it('never replaces a number alone', () => {
    const r = [{ from: 'm/V17.sql', to: 'm/V18.sql' }, { from: 'm/017.up.sql', to: 'm/018.up.sql' }];
    expect(replaceNames('V17 017 V17.sql 017.up.sql', r)).toBe('V17 017 V18.sql 018.up.sql');
  });

  it('replaces in one pass, so new names are not renamed again', () => {
    const r = [{ from: 'm/017_x.sql', to: 'm/018_x.sql' }, { from: 'm/018_x.sql', to: 'm/019_x.sql' }];
    expect(replaceNames('017_x.sql 018_x.sql 017_x', r)).toBe('018_x.sql 019_x.sql 018_x');
  });

  it('takes the folder to tell two files of one name apart, and else leaves the name', () => {
    const r = [{ from: 'a/017_x.sql', to: 'a/018_x.sql' }, { from: 'b/017_x.sql', to: 'b/030_x.sql' }];
    expect(replaceNames('a/017_x.sql b/017_x.sql 017_x.sql ./017_x', r)).toBe('a/018_x.sql b/030_x.sql 017_x.sql ./017_x');
  });

  it('compares the whole written path with the folder of the renamed file', () => {
    const r = [{ from: 'a/migrations/017_x.sql', to: 'a/migrations/018_x.sql' }];
    for (const before of ['', '/', 'migrations/', 'a/migrations/', './a/migrations/', '../migrations/', '../../a/migrations/', '/app/a/migrations/', 'src/a/migrations/', 'file:///srv/a/migrations/', 'x="a/migrations/', '(a//migrations/']) {
      expect(replaceNames(`${before}017_x.sql`, r), before).toBe(`${before}018_x.sql`);
    }
    for (const before of ['b/migrations/', '/app/b/migrations/', '../b/migrations/', 'xa/migrations/', '@a/migrations/', 'a/old/', 'a/migrations/../', 'migrations/a/']) {
      expect(replaceNames(`${before}017_x.sql`, r), before).toBe(`${before}017_x.sql`);
    }
  });

  it('counts only an empty path for a file at the root', () => {
    const r = [{ from: '017_x.sql', to: '018_x.sql' }];
    expect(replaceNames('./017_x.sql ../017_x.sql b/017_x.sql', r)).toBe('./018_x.sql ../018_x.sql b/017_x.sql');
  });

  it('keeps a new name as text', () => {
    expect(replaceNames('017_$&.sql', [{ from: 'm/017_$&.sql', to: 'm/018_$&.sql' }])).toBe('018_$&.sql');
    expect(replaceNames('017_(a+)+.sql', [{ from: 'm/017_(a+)+.sql', to: 'm/018_(a+)+.sql' }])).toBe('018_(a+)+.sql');
    expect(replaceNames('anything', [])).toBe('anything');
  });

  it('reads a long hostile line in no time', () => {
    const r = [{ from: `m/017_${'a.'.repeat(100)}sql`, to: `m/018_${'a.'.repeat(100)}sql` }];
    const line = `${'017_'.repeat(100_000)}${`017_${'a.'.repeat(99)}b/`.repeat(1000)}${'/'.repeat(100_000)}`;
    const start = Date.now();
    expect(replaceNames(line, r)).toBe(line);
    replaceNames(`${'m/'.repeat(100_000)}${'017_a '.repeat(50_000)}`, r);
    replaceNames(`${'x'.repeat(200_000)}/017_a ${'017_a/'.repeat(50_000)}${'/'.repeat(100_000)}017_a`, r);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe('goesFirst', () => {
  const low = (o: Record<string, Record<string, number>>): ReadonlyMap<string, ReadonlyMap<string, number>> =>
    new Map(Object.entries(o).map(([k, v]) => [k, new Map(Object.entries(v))]));

  it('lets the change with the lower number go first, also over a chain', () => {
    expect(goesFirst('A', ['A', 'B'], low({ A: { m: 18 }, B: { m: 17 } }))).toBe('B');
    expect(goesFirst('B', ['A', 'B'], low({ A: { m: 18 }, B: { m: 17 } }))).toBe('B');
    expect(goesFirst('A', ['A', 'B', 'C'], low({ A: { m: 19 }, B: { m: 18 }, C: { m: 17 } }))).toBe('C');
    expect(goesFirst('A', ['A', 'B', 'C'], low({ A: { m: 19 }, B: { m: 18, d: 9 }, C: { d: 8 } }))).toBe('C');
  });

  it('holds nobody up for equal numbers or other folders', () => {
    expect(goesFirst('A', ['B', 'A'], low({ A: { m: 17 }, B: { m: 17 } }))).toBe('A');
    expect(goesFirst('A', ['B', 'A'], low({ A: { m: 17 }, B: { d: 1 } }))).toBe('A');
    expect(goesFirst('A', ['A'], low({}))).toBe('A');
  });

  it('takes the first of the line in a circle, from each start', () => {
    const circle = low({ A: { m: 1, d: 2 }, B: { m: 2, d: 1 }, C: { m: 9 } });
    for (const from of ['A', 'B', 'C']) expect(goesFirst(from, ['C', 'B', 'A'], circle), from).toBe('B');
    for (const from of ['A', 'B', 'C']) expect(goesFirst(from, ['C', 'A', 'B'], circle), from).toBe('A');
    // The change that asks need not be in the line itself.
    expect(goesFirst('A', ['B'], circle)).toBe('B');
  });

  it('lets what goes before a circle go first', () => {
    const o = low({ A: { m: 2, d: 3 }, B: { m: 3, d: 2 }, Z: { m: 1 } });
    for (const from of ['A', 'B', 'Z']) expect(goesFirst(from, ['A', 'B', 'Z'], o), from).toBe('Z');
  });

  it('is not held up by a change that is not waiting, also in the middle of a chain', () => {
    const o = low({ A: { m: 19 }, B: { m: 18 }, C: { m: 17, d: 1 } });
    expect(goesFirst('A', ['A'], o)).toBe('A');
    expect(goesFirst('A', ['A', 'B'], o)).toBe('B');
    expect(goesFirst('A', ['A', 'C'], low({ A: { m: 19 }, B: { m: 18, d: 2 }, C: { d: 1 } }))).toBe('A');
  });
});
