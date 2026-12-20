#!/usr/bin/env bash
# Usage: bash scripts/solid2-inventory.sh
# Scans src/ for SolidJS 1.x APIs that are removed or changed in Solid 2.0 and
# prints a summary table (API | lines | files) followed by a per-API file list.
# docs/SOLID2_READINESS.md is curated by hand; this output is never written there.
# Counts are raw text matches: import lines, comments and same-named local helpers
# are included, so read the file lists before treating a count as a call-site count.
#
# Boundary class: POSIX ERE has no \w inside brackets, so `(^|[^.[:alnum:]_$])`
# keeps `on(` from matching `button(`, `.on(`, `$on(`, `addEventListener(` etc.
# Works with BSD (macOS) and GNU grep.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

SCAN_DIR="src"
B='(^|[^.[:alnum:]_$])'

# "label|ERE" pairs. The first `|` separates the label from the pattern, so the
# pattern may itself contain `|`.
APIS=(
  "createResource|createResource"
  "startTransition/useTransition|startTransition|useTransition"
  "batch(|${B}batch\\("
  "on(|${B}on\\("
  "produce(|${B}produce\\("
  "createComputed|createComputed"
  "createMutable|createMutable"
  "reconcile(|reconcile\\("
  "<Suspense|<Suspense"
  "ErrorBoundary|ErrorBoundary"
  "<For|<For[ >]"
  "<Index|<Index[ >]"
  "onMount|onMount"
  "mergeProps|mergeProps"
  "splitProps|splitProps"
  ".Provider|\\.Provider"
  "createEffect(|createEffect\\("
  "classList=|classList="
  "from \"solid-js/web\"|from \"solid-js/web\""
  "from \"solid-js/store\"|from \"solid-js/store\""
)

# Prints matching lines (path:line:text) for an ERE; never fails on zero matches.
scan() {
  grep -rnE --include='*.ts' --include='*.tsx' -e "$1" "$SCAN_DIR" || true
}

summary=""
details=""
for entry in "${APIS[@]}"; do
  label="${entry%%|*}"
  pattern="${entry#*|}"
  matches="$(scan "$pattern")"
  if [[ -z "$matches" ]]; then
    lines=0
    files=0
    file_list="  (none)"
  else
    lines="$(printf '%s\n' "$matches" | wc -l | tr -d ' ')"
    # Per-file line counts, e.g. "src/app/x.tsx (3)".
    file_list="$(printf '%s\n' "$matches" | cut -d: -f1 | sort | uniq -c | awk '{ printf "  %s (%s)\n", $2, $1 }')"
    files="$(printf '%s\n' "$file_list" | wc -l | tr -d ' ')"
  fi
  summary+="$(printf '%-34s %6s %6s' "$label" "$lines" "$files")"$'\n'
  details+="--- ${label}  [${lines} lines, ${files} files]"$'\n'"${file_list}"$'\n\n'
done

printf 'Solid 2 inventory (scope: %s/, *.ts|*.tsx)\n\n' "$SCAN_DIR"
printf '%-34s %6s %6s\n' "API" "lines" "files"
printf '%-34s %6s %6s\n' "----------------------------------" "------" "------"
printf '%s\n' "$summary"
printf '%s' "$details"
