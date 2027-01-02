# Saved linter and type checker output

Real output, saved with `2>&1` from small throwaway projects under `/tmp/lintfx.nVbKI3` (so absolute paths start there, in `js/`, `py/`, `go/` or `rs/`; `pylint.txt`, `ruff-format.txt`, `prettier.txt` and `pnpm-recursive.txt` under `/tmp/lintfx2.UeobIQ`). One file is not real, see the end.

| File | Tool and version | Command |
|---|---|---|
| `eslint.txt` | ESLint 10.17.0 with typescript-eslint | `npm run lint` (`eslint src`) |
| `tsc.txt` | TypeScript 6.0.3 | `npx tsc --noEmit --pretty false` |
| `tsc-pretty.txt` | TypeScript 6.0.3, colour codes kept | `npx tsc --noEmit --pretty` |
| `ruff-full.txt` | ruff 0.16.9 | `ruff check` |
| `ruff-concise.txt` | ruff 0.16.9 | `ruff check --output-format concise` |
| `mypy.txt` | mypy 2.3.1 | `mypy pkg` |
| `mypy-pretty.txt` | mypy 2.3.1 | `mypy --pretty pkg` |
| `flake8.txt` | flake8 7.4.1 | `flake8 pkg` |
| `pyright.txt` | pyright 1.1.414 | `pyright pkg` |
| `eslint-react-hooks.txt` | ESLint 10.17.0, eslint-plugin-react-hooks 7.1.1 (under `/tmp/lintfx3.uSMiHY`) | `npx eslint src` |
| `pylint.txt` | pylint 4.2.1 | `pylint c.py` |
| `ruff-format.txt` | ruff 0.16.9 | `ruff format --check b.py` |
| `prettier.txt` | Prettier 3.10.3 | `prettier --check src/new.ts` |
| `pnpm-recursive.txt` | pnpm 12.31.0, ESLint and `tsc` per package | `pnpm -r --no-bail lint` |
| `golangci-lint.txt` | golangci-lint 2.14.0, go 1.27.5 | `golangci-lint run ./...` |
| `golangci-lint-typecheck.txt` | the same, on code that does not compile | `golangci-lint run ./...` |
| `go-vet.txt` | go 1.27.5 | `go vet ./...` |
| `go-vet-compile.txt` | the same, on code that does not compile | `go vet ./...` |
| `clippy.txt` | clippy 0.1.100, cargo 1.100.1 | `cargo clippy` |
| `clippy-deny.txt` | the same | `cargo clippy -- -D warnings` |
| `clippy-all-targets.txt` | the same | `cargo clippy --all-targets` |
| `clippy-compile-error.txt` | the same, on code that does not compile | `cargo clippy` |

**Not made here:** `dotnet-build.txt`. .NET is not installed on the machine that made these files, so it is written by hand from MSBuild's documented format for errors and warnings (`file(line,column): error CODE: text [project]`), with the summary that `dotnet build` repeats at the end.
