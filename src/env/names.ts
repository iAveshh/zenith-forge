/** Names for resources, outputs, packs, profiles and types (design: "The environment manifest"). */
export const NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;
/** `id@major`, for example `container@1`. */
export const PACK_REF_RE = /^[a-z][a-z0-9-]{0,30}@[1-9][0-9]{0,3}$/;
/** An image pinned by digest: `name[:tag]@sha256:<64 hex>`. */
export const IMAGE_RE = /^[a-z0-9][a-z0-9._/-]{0,199}(:[A-Za-z0-9._-]{1,128})?@sha256:[0-9a-f]{64}$/;

/**
 * Resource names that would make `ZFORGE_<RESOURCE>_<OUTPUT>` start like one of zforge's own variables.
 * test/env-schema.test.ts reads every such variable in src/ and keeps this list complete.
 */
export const RESERVED_RESOURCE_NAMES: readonly string[] = [
  'ticket', 'state', 'change', 'sign', 'credential', 'jira', 'verified', 'deploy', 'answer', 'tool', 'trusted', 'job',
  'review', 'playwright', 'evidence', 'env', 'ci', 'status', 'net',
  'config', 'local', 'pr', 'gh', 'git', 'node', 'cli', 'skip', 'branch', 'stage', 'prompt', 'version', 'prelude',
  'commands', 'requesters', 'dismiss', 'workflow', 'stack', 'handed', 'merge', 'checks',
];

/**
 * zforge's own variables under a first word that a resource may use (a project may have a resource called github or voice): only
 * these whole names are refused.
 */
export const RESERVED_VARIABLES: readonly string[] = ['ZFORGE_GITHUB_APP_KEY', 'ZFORGE_GITHUB_APP_BOT_ID', 'ZFORGE_GITHUB_VOICE_TOKEN', 'ZFORGE_VOICE_AT', 'ZFORGE_VOICE_SLUG', 'ZFORGE_SCAN_PROGRAM', 'ZFORGE_SCAN_WHY', 'ZFORGE_SCAN_MODE', 'ZFORGE_SCAN_COMMIT_MS'];

/** ('worker-vm', 'host') => 'ZFORGE_WORKER_VM_HOST' */
export function envVarName(resource: string, output: string): string {
  return `ZFORGE_${resource}_${output}`.toUpperCase().replace(/-/g, '_');
}
