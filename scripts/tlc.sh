#!/usr/bin/env bash
# Run the TLA+ model checker on a spec: scripts/tlc.sh docs/tla/x/X.tla [extra TLC args]
# Uses X.cfg next to the spec. Downloads tla2tools.jar on first use.
set -euo pipefail
spec="$1"; shift
jar="${TLA2TOOLS_JAR:-$HOME/.cache/tla/tla2tools.jar}"
if [[ ! -f "$jar" ]]; then
  mkdir -p "$(dirname "$jar")"
  curl -fsSL -o "$jar" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
fi
java_bin="java"
if ! java -version >/dev/null 2>&1; then
  for j in /opt/homebrew/opt/openjdk/bin/java /usr/local/opt/openjdk/bin/java; do
    [[ -x "$j" ]] && java_bin="$j" && break
  done
fi
dir="$(cd "$(dirname "$spec")" && pwd)"
name="$(basename "$spec" .tla)"
meta="$(mktemp -d)"
trap 'rm -rf "$meta"' EXIT
cd "$dir"
"$java_bin" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -deadlock \
  -metadir "$meta" -config "$name.cfg" "$name.tla" "$@"
