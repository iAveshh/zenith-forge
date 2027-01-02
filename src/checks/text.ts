/** What a person reads when the lint or type checks hold a change. File names, messages and rules are data. */
import { createHash } from 'node:crypto';
import { scrubSecrets } from '../evidence/scrub.js';
import { box, literal, stopText } from '../github/layout.js';
import { sliceSafe } from '../github/safe-text.js';
import { BUILD_FAILS_WHY, TIMEOUT_WHY, type Kind } from './compare.js';
import type { Problem } from './lint-output.js';
import { CHECKS_FIX_ROUNDS, isOpen, openCount, openProblems, type CheckPart, type ChecksRecord } from './record.js';

const LISTED_MAX = 20;
const LINE_MAX = 150;

const NAME: Record<Kind, string> = { lint: 'lint', types: 'type' };
const SETTING: Record<Kind, string> = { lint: 'lintCommand', types: 'typeCommand' };

const data = (s: string, secrets: string[]): string => literal(sliceSafe(scrubSecrets(s, secrets), LINE_MAX));

/** One problem; a check without a result has no file, and its reason is the message. */
function line(kind: Kind, p: Problem, secrets: string[]): string {
  const where = p.file === '' ? `${NAME[kind]} check` : `${data(p.file, secrets)}${p.line === null ? '' : `, line ${p.line}`}`;
  return `- ${where}: ${data(p.rule === null ? p.message : `${p.message} [${p.rule}]`, secrets)}`;
}

/** At most LISTED_MAX of what is open, and the count of the rest. */
function openList(held: [Kind, CheckPart][], secrets: string[]): string {
  const all = held.flatMap(([kind, p]) => openProblems(p).map((q) => line(kind, q, secrets)));
  const shown = all.slice(0, LISTED_MAX);
  const left = held.reduce((n, [, p]) => n + openCount(p), 0) - shown.length;
  return [...shown, ...(left > 0 ? [`- and ${left} more`] : [])].join('\n');
}

/** "the lint check finds new problems in this change", "the type check gave no result", or both. */
function headline(held: [Kind, CheckPart][]): string {
  const of = (is: (p: CheckPart) => boolean): Kind[] => held.filter(([, p]) => is(p)).map(([k]) => k);
  const build = (p: CheckPart): boolean => p.fixable === true && p.why === BUILD_FAILS_WHY;
  const said = (kinds: Kind[], one: string, two: string): string[] =>
    kinds.length === 0 ? [] : [`the ${kinds.map((k) => NAME[k]).join(' and ')} check${kinds.length === 1 ? ` ${one}` : `s ${two}`}`];
  return [
    ...said(of((p) => p.state !== 'none'), 'finds new problems in this change', 'find new problems in this change'),
    ...(held.some(([, p]) => build(p)) ? ['the build fails on this change'] : []),
    ...said(of((p) => p.fixable === true && !build(p)), 'fails on this change', 'fail on this change'),
    ...said(of((p) => p.state === 'none' && !p.fixable), 'gave no result', 'gave no result'),
  ].join(', and ');
}

/** Where this run shows what the commands printed; '' outside a workflow. */
function runLink(): string {
  const { GITHUB_SERVER_URL: server = '', GITHUB_REPOSITORY: repo = '', GITHUB_RUN_ID: run = '' } = process.env;
  if (!/^https?:\/\/[\w.:-]+$/.test(server) || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9]+$/.test(run)) return '';
  return `The log of a run that ran the checks ends with what each failing command printed: [this run](${server}/${repo}/actions/runs/${run}).`;
}

const mark = (set: string): string => `<!-- zforge:await-checks ${set} -->`;

/**
 * The comment of `await-checks` and its marker: said once for each set of open lists. `again`: nothing was found out, so
 * a person who asks is told once more.
 */
export function checksWaitText(r: ChecksRecord | null, o: { secrets: string[]; unchecked?: boolean }): { mark: string; text: string; again: boolean } {
  const plain = (set: string, why: string, more: string): { mark: string; text: string; again: boolean } =>
    ({ mark: mark(set), text: `${mark(set)}\n${stopText({ why, todo: 'comment `/zforge`.', more })}`, again: true });
  if (r === null || o.unchecked === true) {
    return plain('unchecked', 'the lint and type checks have not run on the newest code', 'The change waits until they have seen it.');
  }
  if (r.unfinished === true && r.late === true) {
    return plain(`late ${sliceSafe(r.codeSig, 16)}`, 'the checks are done, but each run has too little time left for the verification', 'The change waits for the verification. `/zforge` starts a new run.');
  }
  if (r.unfinished === true) {
    return plain(`unfinished ${sliceSafe(r.codeSig, 16)}`, 'the lint and type checks did not finish in the time of a run, also after new runs', 'The change waits until every check has run. `/zforge` goes on with what is left.');
  }
  const held = (['lint', 'types'] as const).flatMap((kind): [Kind, CheckPart][] => {
    const p = r.parts[kind];
    return p !== undefined && isOpen(p) ? [[kind, p]] : [];
  });
  if (held.length === 0) return plain('held', 'this change is held by the lint and type checks', 'The change waits until they have run again.');
  const none = held.some(([, p]) => p.state === 'none');
  const why = held.some(([, p]) => p.state === 'none' && !p.fixable) ? 'No agent goes on: a check without a result leaves nothing for an agent to repair.'
    : r.fixRounds >= CHECKS_FIX_ROUNDS ? 'No agent goes on: the two repair rounds of this change are used up.'
    : 'No agent goes on here. A person decides now.';
  const allows = (without: boolean): string[] =>
    held.flatMap(([kind, p]) => ((p.state === 'none') !== without || p.id === undefined ? [] : [`For the ${NAME[kind]} check: \`/zforge allow ${p.id} <reason>\``]));
  const lists = allows(false);
  const missing = allows(true);
  const todo = box('WARNING', [
    '**What to do:** repair the cause and push, then comment `/zforge`.',
    ...(lists.length === 0 ? [] : ['When the list is right as it is, accept it with a reason, one comment for each check:', ...lists]),
    ...(missing.length === 0 ? [] : ['An allow with a reason lets the change go on without this check\'s result:', ...missing, 'Such an allow ends with the next version of the code.']),
    'To run the checks again, comment `/zforge`.',
  ].join('\n'));
  // The limit of one check; install and build have another.
  const slow = held.filter(([, p]) => p.state === 'none' && p.why === TIMEOUT_WHY).map(([kind]) => `\`stack.${SETTING[kind]}\``);
  const limit = slow.length === 0 ? '' : `Each check has a limit of 10 minutes: make the command faster, or take ${slow.join(' and ')} out of the settings.`;
  const set = createHash('sha256').update(JSON.stringify(held.map(([kind, p]) => [kind, p.id]))).digest('hex').slice(0, 16);
  return { mark: mark(set), again: none, text: [`${mark(set)}\n**zforge stopped: ${headline(held)}.**`, why, todo, limit, openList(held, o.secrets), runLink()].filter((x) => x !== '').join('\n\n') };
}
