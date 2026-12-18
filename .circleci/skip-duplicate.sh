#!/usr/bin/env bash
# Only the setup job may call this: halting must not make test jobs look passed.
set -uo pipefail

# A push to develop or main while it is an open PR's head reaches CircleCI twice, as a push
# and as a PR update. Only the first pipeline for that commit on the branch runs.
case "${TRIGGER_TYPE:-}" in
    github_oauth|github_app|github_server) ;;
    *) exit 0 ;;
esac
if [ -n "${CIRCLE_TOKEN:-}" ] && [ -n "${PIPELINE_NUMBER:-}" ] && [ -n "${CIRCLE_SHA1:-}" ] \
    && command -v jq >/dev/null \
    && jq -e --arg branch "${CIRCLE_BRANCH:-}" 'index($branch) != null' <<< "${ALWAYS_BUILD_BRANCHES:-[]}" >/dev/null 2>&1; then
    slug="${CI_GITHUB_REPOSITORY:-${CIRCLE_PROJECT_USERNAME:-}/${CIRCLE_PROJECT_REPONAME:-}}"
    earlier=$(curl --fail --silent --show-error --max-time 20 --get \
        -H "Circle-Token: ${CIRCLE_TOKEN}" --data-urlencode "branch=${CIRCLE_BRANCH}" \
        "https://circleci.com/api/v2/project/gh/${slug}/pipeline" \
        | jq -r --arg sha "$CIRCLE_SHA1" --argjson number "$PIPELINE_NUMBER" \
            '[.items[] | select(.vcs.revision == $sha and .number < $number) | .number] | min // empty') \
        || earlier=""
    if [ -n "$earlier" ]; then
        echo "Pipeline ${earlier} already runs commit ${CIRCLE_SHA1:0:7} on ${CIRCLE_BRANCH}; skipping this duplicate."
        circleci-agent step halt
        exit 0
    fi
fi
echo "Running the pipeline."
