#!/usr/bin/env bash
# The required CodeQL check. Documentation-only changes pass. Otherwise both
# analyses must succeed and, on a pull request, GitHub's CodeQL code scanning
# check must pass once it has processed this commit's analyses. That check
# fails on new alerts at the repository's failure threshold.
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; echo "$1" >> "$GITHUB_STEP_SUMMARY"; exit 1; }

[[ "${CHANGES_RESULT-}" == success ]] || fail "Change detection did not succeed (${CHANGES_RESULT-})."
if [[ "${RUN-}" == false ]]; then
    echo 'Only documentation changed; CodeQL is not required.' >> "$GITHUB_STEP_SUMMARY"
    exit 0
fi
[[ "${ANALYZE_RESULT-}" == success ]] || fail "CodeQL analysis did not succeed (${ANALYZE_RESULT-})."
[[ "${EVENT_NAME-}" == pull_request ]] || exit 0

categories='["/language:actions","/language:javascript-typescript"]'
deadline=$((SECONDS + ${GATE_TIMEOUT_SECONDS:-600}))
while (( SECONDS < deadline )); do
    # Newest upload time across this merge commit's analyses, once every
    # category has one.
    uploaded=$(gh api "repos/$REPOSITORY/code-scanning/analyses?ref=refs/pull/$PR_NUMBER/merge&per_page=100" \
        --jq "[.[] | select(.commit_sha == \"$MERGE_SHA\")] as \$a
              | if ($categories - [\$a[].category] | length) == 0
                then [\$a[].created_at] | max else empty end") || uploaded=
    check=$(gh api "repos/$REPOSITORY/commits/$HEAD_SHA/check-runs?check_name=CodeQL&per_page=100" \
        --jq '[.check_runs[] | select(.app.slug == "github-advanced-security")] | max_by(.id)
              | select(. != null) | [.status, (.conclusion // ""), (.completed_at // ""), .output.title] | @tsv') || check=
    if [[ -n "$uploaded" && -n "$check" ]]; then
        IFS=$'\t' read -r status conclusion completed title <<< "$check"
        if [[ "$status" == completed && ! "$completed" < "$uploaded" ]]; then
            case "$conclusion" in
                success | neutral) echo "CodeQL: $title" >> "$GITHUB_STEP_SUMMARY"; exit 0 ;;
                *) fail "CodeQL check $conclusion: $title" ;;
            esac
        fi
    fi
    sleep "${GATE_POLL_SECONDS:-10}"
done
fail 'Timed out waiting for the CodeQL code scanning check on this commit.'
