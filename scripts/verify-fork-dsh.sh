#!/usr/bin/env bash
# Run from a checkout of the retention fork, with Node 24.9+ and npm on PATH.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
target=${1:-latest}
case "$target" in
  latest|next|alpha) ;;
  *) [[ "$target" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo "Expected a DSH version or npm channel" >&2; exit 2; } ;;
esac
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cd "$root"
npm ci --no-audit --no-fund
npm run build
# The bare Git URL installs these bundles directly from the repository.
if [[ -e .git ]] && [[ -n $(git status --porcelain --untracked-files=all -- dist ':(exclude)dist/build-info.json') ]]; then
    git status --short -- dist ':(exclude)dist/build-info.json'
    echo "Rebuild and commit the root distribution for Git installations." >&2
    exit 1
fi
./node_modules/.bin/tsc --noEmit
npm install --prefix "$fixture/harness" --no-audit --no-fund "@deepseek-ai/dsh@$target"
export E2E_DSH_BIN="$fixture/harness/node_modules/.bin/dsh"
export ACP_TEST_E2E_DSH_NATIVE=1
"$E2E_DSH_BIN" --version
node --import ./tests/preload-storage-baseline.mjs --import tsx --test \
  tests/client-build-note.test.ts tests/config-file-cache.test.ts \
  tests/dist-ready.test.ts tests/dsh-continuation.test.ts tests/dsh-native.test.ts \
  tests/issue7190-dsh-runtime-preset-coverage.test.ts tests/e2e/e2e-native-dsh.test.ts \
  tests/e2e/e2e-native-dsh-persona.test.ts
