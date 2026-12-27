import type { Effort } from '../config/schema.js';

/**
 * The lowest Claude Code version that knows a model. An older one still runs it, at the wrong effort and about twice the
 * recorded cost (a mock run of `claude-sonnet-5-6` on 2.1.319), so validate-config and `zforge run` stop first.
 * Source: the Claude Code changelog; 2.1.354 is the first release that lists Sonnet 5.6.
 */
const NEEDS: readonly [model: string, version: string][] = [['claude-sonnet-5-6', '2.1.354']];

/**
 * `id` also with a provider prefix (`anthropic/`, `us.anthropic.`), a date or `-latest`, a Bedrock or OpenRouter suffix,
 * or OpenRouter's `5.6`.
 */
function isModel(model: string, id: string): boolean {
  return new RegExp(`(^|[./])${id.replace(/-(\d+)-(\d+)$/, '-$1[-.]$2')}([-@]\\d{8}|-latest)?(-v\\d+(:\\d+(:\\d+k)?)?)?(:[a-z]+)?$`).test(model);
}

/** The version a model id needs, or undefined for a model not in the table (nothing is checked). */
export function modelNeeds(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  return NEEDS.find(([id]) => isModel(model, id))?.[1];
}

/**
 * The models that do not take every effort, with the ones they take. Seen on 2026-12-27 in what Claude Code 2.1.354 sent
 * to a stand-in endpoint: no effort for the first two, and `high` in place of a value left out of the others.
 */
const EFFORTS_TAKEN: readonly [model: string, taken: readonly Effort[]][] = [
  ['claude-haiku-4-5', []],
  ['claude-sonnet-4', []],
  ['claude-sonnet-4-0', []],
  ['claude-sonnet-4-5', []],
  ['claude-opus-4-5', ['low', 'medium', 'high']],
  ['claude-opus-4-6', ['low', 'medium', 'high', 'max']],
  ['claude-sonnet-4-6', ['low', 'medium', 'high', 'max']],
];

/**
 * What happens to `effort` with `model` when it has no effect as written: `none` when the model takes no effort, `high`
 * when it runs as high. Undefined: it runs as written, or the model is not in the table.
 */
export function effortLoses(model: string | undefined, effort: Effort): 'none' | 'high' | undefined {
  if (model === undefined) return undefined;
  const taken = EFFORTS_TAKEN.find(([id]) => isModel(model, id))?.[1];
  if (taken === undefined || taken.includes(effort)) return undefined;
  return taken.length === 0 ? 'none' : 'high';
}
