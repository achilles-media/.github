#!/usr/bin/env bash
set -euo pipefail

central="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
check="${1:?expected check: secrets, workflows, deployment or up-to-date}"
directory="${2:?expected directory}"

case "${check}" in
  secrets)
    # Include secrets removed in later commits.
    if [[ "$(git -C "${directory}" rev-parse --is-shallow-repository)" == "true" ]]; then
      echo "ERROR: full history required (use fetch-depth: 0)" >&2
      exit 1
    fi
    gitleaks git --no-banner --redact --log-opts=HEAD "${directory}"
    ;;
  workflows)
    cd "${directory}"
    if [[ ! -d .github/workflows ]]; then
      echo "ERROR: ${directory}/.github/workflows does not exist" >&2
      exit 1
    fi
    config_actionlint="${central}/config/actionlint.yaml"
    [[ -f .github/actionlint.yaml ]] && config_actionlint=".github/actionlint.yaml"
    config_zizmor="${central}/config/zizmor.yml"
    [[ -f .github/zizmor.yml ]] && config_zizmor=".github/zizmor.yml"
    failed=0
    echo "actionlint, configuration: ${config_actionlint}"
    actionlint -config-file "${config_actionlint}" || failed=1
    echo "zizmor, configuration: ${config_zizmor}"
    zizmor --offline --no-progress --config "${config_zizmor}" .github || failed=1
    exit "${failed}"
    ;;
  deployment)
    # Validate locally without access to deployment credentials.
    cd "${directory}"
    env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_API_KEY -u CLOUDFLARE_EMAIL \
      CI=true WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true \
      npx --no-install wrangler deploy --dry-run
    ;;
  up-to-date)
    outputDir="${3:?expected publish directory}"
    command="${4:?expected build command}"
    cd "${directory}"
    echo "Running: ${command}"
    bash -euo pipefail -c "${command}"
    changes="$(git status --porcelain -- "${outputDir}")"
    if [[ -n "${changes}" ]]; then
      echo "ERROR: \"${outputDir}\" is out of date. Run \"${command}\" and commit the output:" >&2
      echo "${changes}" >&2
      git --no-pager diff --stat -- "${outputDir}" >&2
      exit 1
    fi
    echo "OK: \"${outputDir}\" is up to date."
    ;;
  *)
    echo "Unknown check: ${check}" >&2
    exit 2
    ;;
esac
