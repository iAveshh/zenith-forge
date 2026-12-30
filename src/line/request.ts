/**
 * The merge line: does a change's `/zforge merge` count now? Nothing is recorded on the branch; GitHub is asked each
 * time. The request never covers code a person pushed after it: who pushed comes from GitHub's repository activity
 * list, which a commit cannot forge. What cannot be told does not count.
 */
import { parseCommand, type CommandKind } from '../github/command.js';
import { isBotLogin, unedited, WORKFLOW_BOT, type BranchPush, type IssueComment } from '../github/client.js';

export type RequestState =
  /** `codeAt`: the branch tip when the comment was written. `offAt`: the newest `merge off` before it. */
  | { counts: true; id: number; login: string; at: string; codeAt: string; offAt?: number }
  /** `early`: the only merge comment was written before the change was finished. */
  | { counts: false; why: 'none' | 'off' | 'early' | 'edited' | 'fix-after' | 'fix-open' | 'pushed-after' | 'unreadable'; id?: number };

const COMMANDS: readonly CommandKind[] = ['merge', 'merge-off', 'fix', 'revise'];

/**
 * `comments`: the pull request's conversation; `pushes`: the branch's activity, newest first; `tip`: the branch now.
 * `isPerson` must reject when it cannot tell (a `merge off` must not be lost to a failed lookup); `sameTree` compares
 * the files of two commits. `early`: ids of merge comments zforge answered with "not finished": never a request.
 */
export async function requestOf(o: {
  comments: IssueComment[]; pushes: BranchPush[]; isPerson: (l: string) => Promise<boolean>; sameTree: (a: string, b: string) => Promise<boolean>; tip: string;
  early?: ReadonlySet<number>;
}): Promise<RequestState> {
  const commands = o.comments
    .flatMap((c) => {
      const p = c.bot === true || isBotLogin(c.login) ? null : parseCommand(c.body);
      // `update renumber` ends a request as `fix` does: its code is new.
      const kind = p?.renumber === true ? 'fix' : p?.kind;
      return kind !== undefined && COMMANDS.includes(kind) ? [{ c, kind }] : [];
    })
    .sort((a, b) => Date.parse(b.c.at) - Date.parse(a.c.at) || (b.c.id ?? 0) - (a.c.id ?? 0));
  let found: IssueComment | null = null;
  let fixed = false;
  let early: number | undefined;
  let offAt: number | undefined;
  const tooEarly = (): RequestState => (early === undefined ? { counts: false, why: 'none' } : { counts: false, why: 'early', id: early });
  try {
    for (const { c, kind } of commands) {
      // Past the request only an earlier `merge off` matters.
      if (found !== null && kind !== 'merge-off') continue;
      if (!(await o.isPerson(c.login))) continue;
      if (found !== null) {
        offAt = c.id;
        break;
      }
      if (kind === 'fix' || kind === 'revise') {
        fixed = true;
        continue;
      }
      if (kind === 'merge-off') return early !== undefined ? tooEarly() : { counts: false, why: 'off', ...(c.id === undefined ? {} : { id: c.id }) };
      if (c.id !== undefined && o.early?.has(c.id) === true) {
        early ??= c.id;
        continue;
      }
      found = c;
    }
  } catch {
    return { counts: false, why: 'unreadable' };
  }
  if (found === null) return tooEarly();
  const id = found.id;
  const asked = Date.parse(found.at);
  if (id === undefined || Number.isNaN(asked)) return { counts: false, why: 'unreadable' };
  // A newer comment that was answered "not finished" is the last one the person wrote: when the request before it is
  // dead, they hear about that comment once the change is finished, not again about the old one.
  const dead = (why: 'edited' | 'fix-after' | 'pushed-after'): RequestState => (early === undefined ? { counts: false, why, id } : tooEarly());
  if (!unedited(found)) return dead('edited');
  if (fixed) return dead('fix-after');
  const unreadable: RequestState = { counts: false, why: 'unreadable', id };

  const times = o.pushes.map((p) => Date.parse(p.at));
  // Both have whole seconds: a push in the comment's second may be before it or after it.
  if (times.some((t) => Number.isNaN(t) || t === asked)) return unreadable;
  const before = o.pushes.find((_, i) => times[i]! < asked);
  if (before === undefined || o.pushes[0]!.after !== o.tip) return unreadable;
  try {
    for (const [i, p] of o.pushes.entries()) {
      if (times[i]! < asked || p.actor === WORKFLOW_BOT) continue;
      if (!(await o.sameTree(p.before, p.after))) return dead('pushed-after');
    }
  } catch {
    return unreadable;
  }
  return { counts: true, id, login: found.login, at: found.at, codeAt: before.after, ...(offAt === undefined ? {} : { offAt }) };
}
