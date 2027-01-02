/** What every source of alerts gives, behind one interface. */
import type { RawAlert } from './record.js';

/**
 * A failed read. It carries the status code and never a word of the answer: anyone can send an error.
 * `github`: GitHub could not be read. `repository`: git could not read the project's files. `ended`: the run ended
 * before it could say what it read. `command`: the project's own command failed. `output`: none of its lines was in a
 * form that zforge knows. `slow`: git did not answer in time when `write` checked the records.
 */
export class AlertReadError extends Error {
  constructor(readonly reason: 'refused' | 'unreachable' | 'not-understood' | 'github' | 'repository' | 'ended' | 'command' | 'output' | 'slow', readonly status?: number) {
    super(`alert read failed: ${reason}${status === undefined ? '' : ` (HTTP ${status})`}`);
    this.name = 'AlertReadError';
  }
}

export interface ListedAlert { id: string; raw: RawAlert } // raw.frames empty

export interface AlertSource {
  /**
   * `full`: the tool had as many as were asked for, so there may be more. `leftOut`: entries that are left out on
   * purpose (another kind of issue, not unresolved). `dropped`: one for each entry in a form that zforge does not know,
   * its id where that passes the check.
   */
  list(): Promise<{ alerts: ListedAlert[]; full: boolean; leftOut: number; dropped: (string | null)[] }>;
  /** The alert with its newest event read. */
  detail(a: ListedAlert): Promise<RawAlert>;
}
