import { isAbsolute, join } from 'node:path';

/**
 * What project commands get besides the minimal environment, so that they see what the install step installed: the
 * PATH the config step published (declared tools first) and the package folders of the runner's real home, while HOME
 * stays fresh. Empty without ZFORGE_STACK_HOME (local runs, an older workflow). Only named package folders, and never
 * LD_LIBRARY_PATH. One of them can hold a login: CARGO_HOME has credentials.toml after `cargo login`, so a self-hosted
 * runner must not have one (docs/workflow.md, "Trusted tools"). Trusted code keeps ZFORGE_TRUSTED_PATH and uses none of this.
 * `accountHome` (network limits, a command run as another account): it cannot write the runner's package folders, so
 * they are left to their defaults under its own home, and its own program folders are added to the PATH. The toolchains
 * (RUSTUP_HOME, JAVA_HOME, DOTNET_ROOT), which are only read, stay.
 * `own` (the lint and type checks): the package folders are under this folder, and its program folders stand before the
 * others on the PATH, so that an install here writes nowhere another run reads.
 */
export function stackEnv(parent: NodeJS.ProcessEnv, accountHome?: string, own?: string): Record<string, string> {
  const home = parent['ZFORGE_STACK_HOME'];
  if (home === undefined || !isAbsolute(home)) return {};
  const path = parent['ZFORGE_STACK_PATH'];
  const programs = (folder: string | undefined): string[] => (folder === undefined ? [] : [join(folder, '.local/bin'), join(folder, '.cargo/bin')]);
  const packages = own ?? (accountHome === undefined ? home : undefined);
  const out: Record<string, string> = {
    ...(path ? { PATH: [...programs(own), path, ...programs(accountHome)].join(':') } : {}),
    RUSTUP_HOME: join(home, '.rustup'),
    ...(packages === undefined ? {} : {
      PYTHONUSERBASE: join(packages, '.local'),
      GOMODCACHE: join(packages, 'go/pkg/mod'),
      CARGO_HOME: join(packages, '.cargo'),
      POETRY_VIRTUALENVS_PATH: join(packages, '.cache/pypoetry/virtualenvs'),
      WORKON_HOME: join(packages, '.local/share/virtualenvs'),
      UV_PYTHON_INSTALL_DIR: join(packages, '.local/share/uv/python'),
    }),
  };
  // Set by the setup actions (or the runner image).
  for (const name of ['JAVA_HOME', 'DOTNET_ROOT', 'GOTOOLCHAIN']) {
    const v = parent[name];
    if (v !== undefined) out[name] = v;
  }
  return out;
}
