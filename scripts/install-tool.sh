#!/usr/bin/env bash
set -euo pipefail

destination="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ci-tools"
mkdir -p "${destination}"

install() {
  local name="$1" url sha member
  case "${name}" in
    gitleaks)
      url="https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz"
      sha="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
      member="gitleaks"
      ;;
    actionlint)
      url="https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz"
      sha="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
      member="actionlint"
      ;;
    zizmor)
      url="https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz"
      sha="3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43"
      member="zizmor"
      ;;
    lychee)
      url="https://github.com/lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-x86_64-unknown-linux-gnu.tar.gz"
      sha="1f4e0ef7f6554a6ed33dd7ac144fb2e1bbed98598e7af973042fc5cd43951c9a"
      member="lychee-x86_64-unknown-linux-gnu/lychee"
      ;;
    *)
      echo "Unknown tool: ${name}" >&2
      return 2
      ;;
  esac

  local archive="${destination}/${name}.tar.gz"
  curl -fsSL --retry 3 -o "${archive}" "${url}"
  echo "${sha}  ${archive}" | sha256sum --check --quiet
  tar -xzf "${archive}" -C "${destination}" --strip-components="$(awk -F/ '{print NF-1}' <<<"${member}")" "${member}"
  rm -f "${archive}"
  echo "Installed ${name} in ${destination}"
}

for tool in "$@"; do
  install "${tool}"
done

if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "${destination}" >>"${GITHUB_PATH}"
fi
