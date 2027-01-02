/**
 * `/zforge allow <id> <reason>` for a lint or type list: the rules of the security scan's `readAllows`, on checks.json.
 * An id stands for one list, so a comment written before the list changed does not count.
 */
import { unedited, type IssueComment } from '../github/client.js';
import { allowComments, allowParts, answeredMarker, cleanReason, isCheckId, notRun, type IsPerson } from '../github/command.js';
import { SCAN_REASON_MAX } from '../scan/record.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { isOpen, listKeys, type ChecksRecord } from './record.js';
import type { Kind } from './compare.js';

/**
 * The comments newer than `record.readTo`, in the order of their ids: the record with what they allow, and one answer for
 * each that did not count (none without write access). `failed`: a permission lookup rejected, so reading stopped before
 * that comment. `isPerson` must reject on a failed lookup (strictPerson).
 */
export async function readCheckAllows(comments: IssueComment[], isPerson: IsPerson, record: ChecksRecord, secrets: string[] = secretValuesFrom()): Promise<{ record: ChecksRecord; answers: { comment: number; text: string }[]; failed: boolean }> {
  const out: ChecksRecord = { ...record, parts: { ...record.parts } };
  const answers: { comment: number; text: string }[] = [];
  for (const c of allowComments(comments, record.readTo)) {
    const { id, rest } = allowParts(c.text);
    if (!isCheckId(id)) continue;
    let person: boolean;
    try {
      person = await isPerson(c.login);
    } catch {
      return { record: out, answers, failed: true };
    }
    out.readTo = c.id;
    if (!person) continue;
    const kind: Kind = id.startsWith('lint-') ? 'lint' : 'types';
    const part = out.parts[kind];
    const reason = cleanReason(rest, secrets);
    const why = !unedited(c) ? 'the comment was edited after it was written. Write the command again as a new comment.'
      : part === undefined || !/^(lint|types)-[0-9a-f]{12}$/.test(id) ? 'there is no finding with this id. Copy the id from the zforge comment about the checks into a new comment.'
      : part.id !== id ? 'the list has changed since; the comment of zforge has the new id.'
      : part.allowed?.id === id ? 'this list is already allowed.'
      : !isOpen(part) ? 'this list does not hold the change.'
      : reason === '' ? 'it needs a reason after the id, such as `generated code`. Write the command again as a new comment.'
      : reason.length > SCAN_REASON_MAX ? `the reason is longer than ${SCAN_REASON_MAX} characters. Write the command again as a new comment.`
      : null;
    if (why !== null) answers.push({ comment: c.id, text: `${answeredMarker(c.id)}\n${notRun({ kind: 'allow', login: c.login }, why)}` });
    // A missing result has no problems of its own: the list allowed before stays allowed when the check runs again.
    else out.parts[kind] = { ...part!, allowed: { by: c.login, at: c.at, reason, comment: c.id, id, keys: part!.state === 'none' ? part!.allowed?.keys ?? {} : listKeys(part!) } };
  }
  return { record: out, answers, failed: false };
}
