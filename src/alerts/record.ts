/**
 * The alert record (docs/superpowers/specs/2027-01-02-alert-tickets-design.md): the only form in which an alert leaves
 * the checks. Every string has a bounded shape, so that text an error's sender chose cannot travel in it.
 */
import { z } from 'zod';

export interface Place { file: string; line?: number; moved?: true; fn?: string }
export interface AlertRecord {
  source: 'sentry' | 'glitchtip' | 'command';
  id: string; // digits; command: sha256 hex
  kind?: string; count: number; users?: number;
  firstSeen: string; lastSeen: string; // ISO, UTC, to the minute
  release?: string; // as it stands in the repository (commit id or tag)
  releaseCommit?: string; // 40 hex
  places: Place[]; // 0 to 5
  shortName?: string;
}
/** An alert whose newest event was not read: enough to count with. Never opens a ticket, never counts as "no place". */
export interface LightRecord { source: AlertRecord['source']; id: string; count: number; users?: number; firstSeen: string; lastSeen: string; light: true }
/** What a source hands over. Raw, never logged, never stored. */
export interface RawAlert {
  id: unknown; kind?: unknown; count: unknown; users?: unknown; firstSeen: unknown; lastSeen: unknown;
  environment?: unknown; release?: unknown; shortName?: unknown;
  frames: { file?: unknown; line?: unknown; fn?: unknown }[]; // newest first
}

export const PLACES_MAX = 5;
export const NAME_MAX = 80;
export const FILE_MAX = 300;
export const ID_RE = /^\d{1,24}$/;
export const IDENTIFIER_RE = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
/** A commit id or a tag: nothing a command or Markdown could read as more than a name. */
export const RELEASE_RE = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,99}$/;
export const NO_CONTROL_RE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;

const name = z.string().max(NAME_MAX).regex(IDENTIFIER_RE);
const time = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
const count = z.number().int().nonnegative();
const source = z.enum(['sentry', 'glitchtip', 'command']);
const common = { source, id: z.string(), count, users: z.number().int().positive().optional(), firstSeen: time, lastSeen: time };
const idFits = (r: { source: string; id: string }): boolean => (r.source === 'command' ? /^[0-9a-f]{64}$/ : ID_RE).test(r.id);

const placeSchema = z.strictObject({
  file: z.string().min(1).max(FILE_MAX).regex(NO_CONTROL_RE),
  line: z.number().int().positive().max(10_000_000).optional(),
  moved: z.literal(true).optional(),
  fn: name.optional(),
});

export const recordSchema: z.ZodType<AlertRecord> = z.strictObject({
  ...common,
  kind: name.optional(),
  release: z.string().regex(RELEASE_RE).optional(),
  releaseCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  places: z.array(placeSchema).max(PLACES_MAX),
  shortName: z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,99}-[A-Z0-9]{1,8}$/).optional(),
}).refine(idFits) as z.ZodType<AlertRecord>;

export const lightSchema: z.ZodType<LightRecord> = z.strictObject({ ...common, light: z.literal(true) }).refine(idFits) as z.ZodType<LightRecord>;
