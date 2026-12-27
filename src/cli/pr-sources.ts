// A leaf module: the workflow's prelude (src/ci/script.ts) reads the list while the modules load.
/** The evidence files the pull request is built from (plan.md, review.md and test-output.txt: to link them). */
export const PR_SOURCES = ['pr.md', 'spec.md', 'meta.json', 'test-result.json', 'baseline.json', 'cost.json', 'ai-review.json', 'ai-review-decisions.json', 'deploy.json', 'plan.md', 'review.md', 'test-output.txt'] as const;
