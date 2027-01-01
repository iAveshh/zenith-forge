// Bundles src/cli.ts into dist/zforge.mjs, the member's program into dist/zforge-member.mjs, the assistant's tool server into dist/zforge-assistant.mjs, and the status app (server with its view inlined) into dist/zforge-status.mjs.
import { build } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const banner = {
  // Bundled CommonJS deps (picomatch) call require() on node builtins; give them one in ESM.
  js: "#!/usr/bin/env node\nimport { createRequire as __zforgeCreateRequire } from 'node:module';\nconst require = __zforgeCreateRequire(import.meta.url);",
};

// Each build returns esbuild's metafiles: what went into the file (test/third-party.test.ts reads them).
// `define`: only zforge's own tests give one, to name their stand-ins for the scan programs.
export async function buildProgram(entry, outfile, define = {}) {
  const { metafile } = await build({ metafile: true, entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile, banner, logLevel: 'warning',
    define: { __BETTERLEAKS_RULES__: JSON.stringify(readFileSync('src/scan/betterleaks.toml', 'utf8')), __BETTERLEAKS_TEST_PROGRAMS__: '[]', ...define } });
  chmodSync(outfile, 0o755);
  return [metafile];
}

export const buildCli = (outfile = 'dist/zforge.mjs', define) => buildProgram('src/cli.ts', outfile, define);
/** `zforge` on a member's computer (package.json `bin`). */
export const buildMember = (outfile = 'dist/zforge-member.mjs') => buildProgram('src/member/cli.ts', outfile);
/** The tool server of the assistant; the member's program looks for it next to itself. */
export const buildAssistant = (outfile = 'dist/zforge-assistant.mjs') => buildProgram('src/assistant/main.ts', outfile);

/** The view as one self-contained HTML document: styles and script inlined, nothing fetched. */
export async function buildViewHtml() {
  return (await buildView()).html;
}

async function buildView() {
  const result = await build({
    metafile: true,
    entryPoints: ['src/status-app/view/main.tsx'],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    minify: true,
    jsx: 'automatic',
    jsxImportSource: 'preact',
    logLevel: 'warning',
  });
  const js = result.outputFiles[0].text.replace(/<\/(script)/gi, '<\\/$1');
  const css = readFileSync('src/status-app/view/theme.css', 'utf8').replace(/<\/(style)/gi, '<\\/$1');
  const html = `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="zforge-status"></div><script>${js}</script></body></html>\n`;
  return { html, metafile: result.metafile };
}

export async function buildStatusApp(outfile = 'dist/zforge-status.mjs') {
  const view = await buildView();
  const { metafile } = await build({
    metafile: true,
    entryPoints: ['src/status-app/main.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile,
    banner,
    define: { __ZFORGE_STATUS_VIEW__: JSON.stringify(view.html) },
    logLevel: 'warning',
  });
  chmodSync(outfile, 0o755);
  return [view.metafile, metafile];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildCli(process.argv[2] ?? 'dist/zforge.mjs');
  if (process.argv[2] === undefined) {
    await buildMember();
    await buildAssistant();
    await buildStatusApp();
  }
}
