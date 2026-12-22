#!/usr/bin/env bash
# The Docker tests CI leaves out of push and pull-request runs (a release still
# runs them): the extension sandbox, the extension lifecycle in Compose, file
# storage, Pages and the agent container in Compose. Run before pushing a
# change to docker/, the extension runtime, jobs, file storage or Pages. Needs Docker; run `pnpm build` first.
set -euo pipefail
cd "$(dirname "$0")/.."

docker build -f docker/Dockerfile -t retainer:extensions-review -t retainer:files-review -t retainer:agent-review .
docker build -f docker/Dockerfile.extension-runner \
  --build-arg RELEASE_DIGEST=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --build-arg BUNDLE_ID=fixture -t retainer:extension-runner-fixture .
pnpm test:extensions:sandbox

node scripts/build-extension-artifacts.mjs --development
digest=$(node -p "JSON.parse(require('fs').readFileSync('artifacts/extensions/fixture/metadata.json')).releaseDigest")
docker build -f docker/Dockerfile.extension-runner --build-arg RELEASE_DIGEST="$digest" \
  --build-arg BUNDLE_ID=fixture -t retainer:extension-runner-fixture .
pnpm test:extensions:compose
pnpm test:files:compose
pnpm test:pages:compose
pnpm test:agent:compose
docker build -f docker/Dockerfile.voice -t retainer:voice-review .
node scripts/test-voice-agents-compose.mjs
