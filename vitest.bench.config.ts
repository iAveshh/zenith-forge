import { defineConfig } from "vitest/config";

// The bench runner (test/bench/run.bench.ts) runs under vitest because the pipeline helper does. It is started by
// `npm run bench`; `npm test` never runs it (its file name is not *.test.ts). No setup file: test/setup-env.ts deletes GITHUB_* and the paid pass needs GITHUB_ACTIONS=true.
export default defineConfig({
  test: {
    include: ["test/bench/run.bench.ts", "test/bench/grade.bench.ts", "test/bench/review/set-runs.bench.ts", "test/bench/review/run.bench.ts", "test/bench/drafts/write.bench.ts"],
    testTimeout: 6 * 3600_000,
    hookTimeout: 600_000,
  },
});
