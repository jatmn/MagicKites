#!/usr/bin/env bash
# Decide whether a CI job needs its checks: writes run=true or run=false to
# $GITHUB_OUTPUT. Only Markdown changes (other than LICENSE.md, which the runner
# image ships) skip them. A pull request compares its checked-out merge commit
# with the base (first parent); a push compares with the previous head. An
# unknown base or an empty diff runs the checks.
# Usage: ci-changes.sh <what is skipped, for the step summary>
set -euo pipefail

skipped=${1:?usage: ci-changes.sh <what is skipped>}

if [[ "${EVENT_NAME-}" == pull_request ]]; then
    base=HEAD^1
elif [[ "${BEFORE-}" =~ ^[0-9a-f]{40}$ && ! "$BEFORE" =~ ^0+$ ]] && git cat-file -e "$BEFORE^{commit}" 2> /dev/null; then
    base=$BEFORE
else
    base=
fi

run=false
if [[ -z "$base" ]]; then
    run=true
else
    changed=0
    while IFS= read -r -d '' path; do
        changed=1
        case "$path" in
            LICENSE.md) run=true ;;
            *.md) ;;
            *) run=true ;;
        esac
    done < <(git diff --no-renames --name-only -z "$base" HEAD)
    if (( ! changed )); then run=true; fi
fi

echo "run=$run" >> "$GITHUB_OUTPUT"
if [[ "$run" == false ]]; then
    echo "Only documentation changed; $skipped skipped." >> "$GITHUB_STEP_SUMMARY"
fi
