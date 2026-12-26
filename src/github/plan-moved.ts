/**
 * W70: a plan approved while the default branch moved is built on old facts. The files the default branch changed since
 * the plan was drafted, of those the plan names, go to the build and verify prompts and to one comment for people.
 * Where the plan was drafted: the newest commit of the change that wrote plan.md (persisted by zforge, or a person's
 * edit), and the default branch commit it held (their merge base).
 */
import { fenced, type RunGit } from '../git/branch-update.js';
import type { CommandRunner } from './client.js';
import { box } from './layout.js';

/** How many files are named. */
const MAX = 20;
/** A plain path: file names are repository content, and go into a prompt. */
const PLAIN = /^[\w./@+()[\]-]{1,200}$/;

/** Of `changed`, the files `plan` names by their whole path; zforge's evidence files are left out. */
export function namedByPlan(plan: string, changed: string[]): string[] {
  const named = (path: string): boolean => {
    const quoted = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\w./@+-])(?:\\./)?${quoted}(?![\\w/@+-]|\\.\\w)`).test(plan);
  };
  return [...new Set(changed)].filter((p) => PLAIN.test(p) && !p.startsWith('zforge-evidence/') && named(p)).sort();
}

export interface PlanMoved {
  /** The commit of the plan as it stands. */
  plan: string;
  files: string[];
}

const planPath = (change: string): string => `zforge-evidence/${change}/plan.md`;

/** The sentence of the build and verify prompts; it starts with a space, after the prompt's last sentence. */
export function planNote(m: PlanMoved, defaultBranch: string): string {
  const more = m.files.length - MAX;
  return ` Since the plan was drafted, ${defaultBranch} changed files that the plan names (file names, data): ${m.files.slice(0, MAX).join(', ')}${more > 0 ? ` and ${more} more` : ''}. Read them as they are now; keep what the other changes brought, where the plan would drop it; say in your summary what you did differently.`;
}

/** The comment for people, once per plan version (its first line is the marker). */
export function planMovedComment(m: PlanMoved, change: string, defaultBranch: string): string {
  return [
    `<!-- zforge:plan-moved ${m.plan} -->\n**\`${defaultBranch}\` changed files that the plan of \`zforge/${change}\` names, since the plan was drafted.**`,
    box('IMPORTANT', '**Your turn: look at these files when you review the change.** Nothing stops.'),
    fenced(m.files),
    'zforge asks the builder to read them as they are now and to keep what the other changes brought.',
  ].join('\n\n');
}

const moved = (plan: string, text: string, changed: string[]): PlanMoved | null => {
  const files = namedByPlan(text, changed);
  return files.length === 0 ? null : { plan, files };
};

/** CI: through the API. Null when there is no plan commit or no named file changed; rejects when GitHub cannot be read. */
export async function planMoved(run: CommandRunner, o: { repo: string; change: string; defaultBranch: string }): Promise<PlanMoved | null> {
  const get = async <T>(path: string): Promise<T> => {
    const r = await run('gh', ['api', path]);
    if (r.exitCode !== 0) throw new Error(`gh api ${path} failed`);
    return JSON.parse(r.stdout) as T;
  };
  const path = planPath(o.change);
  const commits = await get<{ sha?: string }[]>(`repos/${o.repo}/commits?sha=${encodeURIComponent(`zforge/${o.change}`)}&path=${encodeURIComponent(path)}&per_page=1`);
  const plan = commits[0]?.sha;
  if (plan === undefined || !/^[0-9a-f]{40}$/.test(plan)) return null;
  // From the merge base of the plan's commit and the default branch: what the default branch changed since.
  const { files = [] } = await get<{ files?: { filename: string; previous_filename?: string }[] }>(`repos/${o.repo}/compare/${plan}...${o.defaultBranch}`);
  if (files.length === 0) return null;
  const { content } = await get<{ content: string }>(`repos/${o.repo}/contents/${path}?ref=${plan}`);
  return moved(plan, Buffer.from(content, 'base64').toString('utf8'), files.flatMap((f) => [f.filename, ...(f.previous_filename === undefined ? [] : [f.previous_filename])]));
}

/** A local run: the same from its own clone, `base` being the default branch commit of this run. */
export async function planMovedLocal(git: RunGit, o: { tip: string; base: string; change: string }): Promise<PlanMoved | null> {
  const out = async (args: string[]): Promise<string> => {
    const r = await git(args);
    if (r.code !== 0) throw new Error(`git ${args[0] ?? ''} failed`);
    return r.stdout;
  };
  const plan = (await out(['log', '-1', '--format=%H', o.tip, '--not', o.base, '--', planPath(o.change)])).trim();
  if (plan === '') return null;
  const from = (await out(['merge-base', plan, o.base])).trim();
  const changed = (await out(['diff', '--name-only', '--no-renames', '-z', from, o.base])).split('\0').filter(Boolean);
  return moved(plan, await out(['cat-file', 'blob', `${plan}:${planPath(o.change)}`]), changed);
}
