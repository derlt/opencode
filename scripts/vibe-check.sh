#!/usr/bin/env bash
# Is there a new Mistral Vibe release, and does it still fit this provider?
#
#   vibe-check.sh                 compare the newest GitHub release with contract.json
#   vibe-check.sh --tag v3.2.1    check one tag
#   vibe-check.sh --no-canary     only fetch and diff (no install)
#   vibe-check.sh --json          one machine-readable summary line group
#
# Output: <dir>/lane-*.txt (diffs of what we depend on), canary.json, summary.txt.
# Exit 0: nothing new, or the canary passed. Exit 1: the canary failed.
set -uo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
CONTRACT="$REPO_ROOT/packages/core/src/plugin/provider/mistral-vibe/contract.json"
VIBE_URL=${VIBE_URL:-https://github.com/mistralai/mistral-vibe.git}
VIBE_SRC=${VIBE_SRC:-$HOME/projects/opencode/vibe-src}
OUT_ROOT=${VIBE_CHECK_DIR:-/tmp/opencode/vibe-check}

TAG=""
CANARY=1
JSON=0
FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG=${2:?}; shift 2 ;;
    --no-canary) CANARY=0; shift ;;
    --force) FORCE=1; shift ;;
    --json) JSON=1; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() { [ "$JSON" -eq 1 ] || printf '%s\n' "$*"; }
die() { printf 'vibe-check: %s\n' "$*" >&2; exit 2; }

[ -f "$CONTRACT" ] || die "contract not found: $CONTRACT"
command -v git >/dev/null || die "git is required"
TESTED=$(sed -n 's/.*"testedMax": *"\([^"]*\)".*/\1/p' "$CONTRACT")
MINOR=$(sed -n 's/.*"min": *"\([^"]*\)".*/\1/p' "$CONTRACT")
[ -n "$TESTED" ] || die "contract.json has no testedMax"

newest() {
  git ls-remote --tags --refs "$VIBE_URL" 'refs/tags/v*' 2>/dev/null \
    | awk '{print $2}' | sed 's|refs/tags/||' \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1
}

if [ -z "$TAG" ]; then
  TAG=$(newest) || die "could not read tags from $VIBE_URL"
fi
[ -n "$TAG" ] || die "no release tag found"
VERSION=${TAG#v}

# Newer than what we tested? sort -V puts the newest last.
if [ "$FORCE" -eq 0 ] && [ "$(printf '%s\n%s\n' "v$TESTED" "$TAG" | sort -V | tail -1)" = "v$TESTED" ]; then
  say "nothing new: newest is $TAG, tested max is v$TESTED"
  [ "$JSON" -eq 1 ] && printf '{"status":"nothing-new","newest":"%s","tested":"%s"}\n' "$TAG" "$TESTED"
  exit 0
fi

[ -d "$VIBE_SRC/.git" ] || die "no Vibe clone at $VIBE_SRC (set VIBE_SRC)"
git -C "$VIBE_SRC" remote get-url origin 2>/dev/null | grep -q mistral-vibe \
  || die "$VIBE_SRC is not the mistral-vibe clone"

FROM_TAG="v$TESTED"
git -C "$VIBE_SRC" fetch --quiet --tags --force origin "+refs/tags/$TAG:refs/tags/$TAG" 2>/dev/null \
  || die "could not fetch $TAG"
# With --force on the release we already marked tested, diff against the one before it.
if [ "$FROM_TAG" = "$TAG" ]; then
  FROM_TAG=$(git -C "$VIBE_SRC" describe --tags --abbrev=0 "$TAG^" 2>/dev/null || echo "$TAG")
fi
if ! git -C "$VIBE_SRC" rev-parse -q --verify "refs/tags/$FROM_TAG" >/dev/null; then
  FROM_TAG=$(git -C "$VIBE_SRC" describe --tags --abbrev=0 "$TAG^" 2>/dev/null || echo "$TAG")
  say "note: $FROM_TAG is not in the clone; diffing from $FROM_TAG"
fi

OUT="$OUT_ROOT/$TAG"
rm -rf "$OUT"; mkdir -p "$OUT"

say "checking $TAG against tested v$TESTED (from $FROM_TAG)"

paths() { python3 -c 'import json,sys; print(" ".join(json.load(open(sys.argv[1]))["watch"][sys.argv[2]]))' "$CONTRACT" "$1"; }

lane() { # lane <name> <filter-regex>
  local name=$1
  local filter=$2
  local file="$OUT/lane-$name.txt"
  {
    echo "# $TAG vs $FROM_TAG — $name"
    git -C "$VIBE_SRC" diff --stat "$FROM_TAG".."$TAG" -- $(paths "$name") 2>/dev/null
    echo
    if [ -n "$filter" ]; then
      git -C "$VIBE_SRC" diff -U4 "$FROM_TAG".."$TAG" -- $(paths "$name") 2>/dev/null \
        | grep -E "^([-+@])|$filter" | head -600
    else
      git -C "$VIBE_SRC" diff -U4 "$FROM_TAG".."$TAG" -- $(paths "$name") 2>/dev/null | head -600
    fi
    if [ "$(wc -l < "$file")" -ge 600 ]; then echo "... truncated at 600 lines; see $VIBE_SRC"; fi
  } > "$file" 2>/dev/null
  printf '  %-8s %s lines\n' "$name" "$(wc -l < "$file")"
}

M='session/|turn/|config/|agent/initialize|protocolVersion|toolTimeout|clientInfo|ContentBlock'
lane wire "($M)"

# What the release adds that we could use, kept separate from what could break us:
# new server methods, new protocol classes, and new or retired settings keys.
{
  echo "# new server methods — $TAG"
  git -C "$VIBE_SRC" diff -U0 "$FROM_TAG".."$TAG" -- vibe/app_server/protocol.py 2>/dev/null \
    | grep -E '^\+ *"[a-z]+/[a-zA-Z0-9/_]+",' | sed 's/^+ *//' | sort -u
  echo
  echo "# new protocol classes — $TAG"
  git -C "$VIBE_SRC" diff -U0 "$FROM_TAG".."$TAG" -- vibe/app_server/protocol.py 2>/dev/null \
    | grep -E '^\+class [A-Z][A-Za-z0-9]+' | sed 's/^+class //; s/(.*//' | sort -u
  echo
  echo "# settings keys added or retired — $TAG"
  git -C "$VIBE_SRC" diff -U0 "$FROM_TAG".."$TAG" -- vibe/core/config/_setting_keys.py vibe/core/config/vibe_schema.py 2>/dev/null \
    | grep -E '^[+-] *"[a-z][a-z0-9_]+":' | sort -u | head -80
} > "$OUT/surface.txt" 2>/dev/null
printf '  %-8s %s lines\n' surface "$(wc -l < "$OUT/surface.txt")"
lane tools "built-in|reserved|denied|approval"
lane config "VIBE_|setting|env"
lane models "thinking|context|compact|price|model"

# The release notes themselves, first section only.
git -C "$VIBE_SRC" show "$TAG:CHANGELOG.md" 2>/dev/null \
  | awk 'BEGIN{n=0} /^## \[/{n++} n<=1' | head -120 > "$OUT/changelog.txt"

CANARY_STATUS=skipped
CANARY_EXIT=0
if [ "$CANARY" -eq 1 ] && command -v uv >/dev/null; then
  say "canary: installing mistral-vibe $VERSION in a throwaway venv"
  if uv venv --quiet "$OUT/venv" >/dev/null 2>&1 \
    && uv pip install --quiet --python "$OUT/venv/bin/python" "mistral-vibe==$VERSION" >"$OUT/install.log" 2>&1; then
    if python3 "$REPO_ROOT/scripts/vibe-canary.py" \
        --binary "$OUT/venv/bin/vibe-app-server" --expect "$VERSION" --json \
        >"$OUT/canary.json" 2>"$OUT/canary.err"; then
      CANARY_STATUS=pass
    else
      CANARY_STATUS=fail; CANARY_EXIT=1
    fi
  else
    CANARY_STATUS=install-failed; CANARY_EXIT=1
    tail -5 "$OUT/install.log" >> "$OUT/canary.err" 2>/dev/null
  fi
  CANARY_EXIT=$CANARY_EXIT
  [ "$CANARY_STATUS" = pass ] && rm -rf "$OUT/venv"
  say "canary: $CANARY_STATUS"
else
  [ "$CANARY" -eq 1 ] && say "canary: skipped (uv not installed)"
fi

{
  echo "tag: $TAG"
  echo "tested: v$TESTED"
  echo "min: $MINOR"
  echo "from: $FROM_TAG"
  echo "canary: $CANARY_STATUS"
  if [ "$CANARY_STATUS" != pass ] && [ -s "$OUT/canary.err" ]; then
    echo "canary error: $(head -c 400 "$OUT/canary.err" | tr '\n' ' ')"
  fi
  echo "canary log: $OUT/canary.err"
  echo "files: $OUT"
} > "$OUT/summary.txt"
cat "$OUT/summary.txt" | sed 's/^/  /'

[ "$JSON" -eq 1 ] && printf '{"status":"new","tag":"%s","tested":"%s","canary":"%s","dir":"%s"}\n' \
  "$TAG" "$TESTED" "$CANARY_STATUS" "$OUT"

exit "$CANARY_EXIT"
