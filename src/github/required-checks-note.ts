/**
 * W72: zforge pushes with the workflow's token, and GitHub starts no workflow for such a push. Where the default branch
 * requires status checks, its last commit then carries none and the branch rule blocks the merge.
 */
export const requiredChecksNote = (branch: string): string =>
  `\`${branch}\` requires status checks, and GitHub Actions does not run them on zforge's own last commit (its push starts no workflow). To start them, close and reopen the pull request, or push an empty commit to its branch.`;
