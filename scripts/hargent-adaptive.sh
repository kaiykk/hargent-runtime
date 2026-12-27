#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
reject_policy() {
  echo "hargent-adaptive: --policy is set by the wrapper for turn commands" >&2
  exit 1
}
case "${1-}" in
  --policy|--policy=*) reject_policy ;;
  start|continue|review|resume)
    cmd="$1"
    shift
    for arg do
      case "$arg" in
        --) break ;;
        --policy|--policy=*) reject_policy ;;
      esac
    done
    exec node "$root/dist/packages/cli/src/bin.js" "$cmd" --policy adaptive "$@"
    ;;
esac
exec node "$root/dist/packages/cli/src/bin.js" "$@"
