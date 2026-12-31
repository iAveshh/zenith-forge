/** The rules of the scan (betterleaks.toml, whose head says what it is). A bundled program carries the text (scripts/bundle.mjs). */
import { readFileSync } from 'node:fs';

declare const __ZFORGE_BETTERLEAKS_RULES__: string | undefined;

export const rulesText = (): string =>
  typeof __ZFORGE_BETTERLEAKS_RULES__ === 'string' ? __ZFORGE_BETTERLEAKS_RULES__ : readFileSync(new URL('./betterleaks.toml', import.meta.url), 'utf8');
