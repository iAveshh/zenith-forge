/**
 * The names of zforge's own files in a change's evidence folder, as the workflow's RECORD_NAMES: neither the CODE SIG
 * nor the size of a small change counts them.
 */
export const RECORD_NAMES: readonly string[] = [
  'meta.json', 'spec.md', 'plan.md', 'review.md', 'security.md', 'test-output.txt', 'test-result.json', 'cost.json', 'checkpoints.json',
  'deploy.json', 'pr.md', 'ticket.md', 'baseline.json', 'ai-review.json', 'ai-review-replies.json', 'ai-review-decisions.json', 'ai-review-posted.json', 'review-findings.json', 'review-e2e.md', 'review-e2e.json', 'review-e2e-log.jsonl',
  'review-replies-input.json', 'review-fix-empty.json', 'network.json', 'security-scan.json', 'checks.json',
];
/**
 * Record file names given as patterns, after RECORD_NAMES in the workflow's list (extended regular expressions that
 * grep -E and JavaScript read alike): the reviewer's e2e screenshots.
 */
export const RECORD_PATTERNS: readonly string[] = ['review-e2e-[0-9]+\\.png'];
