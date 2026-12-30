/**
 * The project notes: the section `## Project notes` of the root AGENTS.md, where people of a project write facts down
 * for the agents. zforge only reads it (`zforge check`); it never writes there.
 */
import { BEGIN_MD, END_MD } from '../install/install.js';

/** A longer section costs every agent run more than it should (about 750 tokens). */
export const NOTES_LIMIT = 3000;

const HEADING = /^ {0,3}##[ \t]+project notes(?:[ \t]+#+)?[ \t]*$/i;
/** A heading of level 1 or 2 ends the section. */
const NEXT = /^ {0,3}#{1,2}(?:[ \t]|$)/;

/**
 * The text of the notes, and whether their heading stands inside zforge's block; undefined without the heading outside
 * a code fence. The section ends at the next heading of level 1 or 2 outside a code fence, or at a marker of the block.
 */
export function projectNotes(agentsMd: string): { text: string; inBlock: boolean } | undefined {
  let fence: string | null = null;
  let inBlock = false;
  let found: { lines: string[]; inBlock: boolean } | undefined;
  for (const line of agentsMd.replace(/\r\n?/g, '\n').split('\n')) {
    // As the installer finds its block: by the whole line.
    if (line.trim() === BEGIN_MD || line.trim() === END_MD) {
      if (found !== undefined) break;
      inBlock = line.trim() === BEGIN_MD;
      continue;
    }
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence === null && f !== null && !(f[1]![0] === '`' && f[2]!.includes('`'))) fence = f[1]!;
    else if (fence !== null) {
      if (f !== null && f[1]![0] === fence[0] && f[1]!.length >= fence.length && f[2]!.trim() === '') fence = null;
    } else if (found === undefined && HEADING.test(line)) {
      found = { lines: [], inBlock };
      continue;
    } else if (found !== undefined && NEXT.test(line)) break;
    found?.lines.push(line);
  }
  return found === undefined ? undefined : { text: found.lines.join('\n').trim(), inBlock: found.inBlock };
}
