/** What every source of alerts gives, behind one interface. */
import type { RawAlert } from './record.js';

/**
 * A failed read. It carries the status code and never a word of the answer: anyone can send an error.
 * `github`: GitHub could not be read. `ended`: the run ended before it could say what it read.
 */
export class AlertReadError extends Error {
  constructor(readonly reason: 'refused' | 'unreachable' | 'not-understood' | 'github' | 'ended', readonly status?: number) {
    super(`alert read failed: ${reason}${status === undefined ? '' : ` (HTTP ${status})`}`);
    this.name = 'AlertReadError';
  }
}

export interface ListedAlert { id: string; raw: RawAlert } // raw.frames empty

export interface AlertSource {
  /** `full`: the tool had as many as were asked for, so there may be more. */
  list(): Promise<{ alerts: ListedAlert[]; full: boolean }>;
  /** The alert with its newest event read. */
  detail(a: ListedAlert): Promise<RawAlert>;
}
