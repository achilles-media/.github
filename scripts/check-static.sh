#!/usr/bin/env bash
set -euo pipefail

central="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="${central}/node_modules/.bin"
check="${1:?expected check: html, format, biome or links}"
directory="${2:?expected directory}"

if [[ ! -d "${directory}" ]]; then
  echo "ERROR: directory \"${directory}\" does not exist" >&2
  exit 1
fi

tracked_html() {
  git ls-files -z -- "${directory}" | grep -zE '\.html?$' || true
}

case "${check}" in
  html)
    config="${central}/config/htmlvalidate.json"
    [[ -f .htmlvalidate.json ]] && config=".htmlvalidate.json"
    mapfile -d '' files < <(tracked_html)
    if ((${#files[@]} == 0)); then
      echo "No HTML in \"${directory}\"."
      exit 0
    fi
    echo "html-validate on ${#files[@]} file(s), configuration: ${config}"
    "${bin}/html-validate" --config "${config}" -- "${files[@]}"
    ;;
  format)
    config="${central}/config/prettierrc.json"
    [[ -f .prettierrc.json ]] && config=".prettierrc.json"
    mapfile -d '' files < <(tracked_html)
    if ((${#files[@]} == 0)); then
      echo "No HTML in \"${directory}\"."
      exit 0
    fi
    echo "Prettier on ${#files[@]} file(s), configuration: ${config}"
    "${bin}/prettier" --config "${config}" --ignore-path .prettierignore --check -- "${files[@]}"
    ;;
  biome)
    if [[ -f biome.json || -f biome.jsonc ]]; then
      echo "Biome with site settings"
      "${bin}/biome" ci --error-on-warnings --no-errors-on-unmatched "${directory}"
    else
      echo "Biome with shared settings"
      "${bin}/biome" ci --error-on-warnings --no-errors-on-unmatched --config-path="${central}/config" "${directory}"
    fi
    ;;
  links)
    config="${central}/config/lychee.toml"
    [[ -f lychee.toml ]] && config="lychee.toml"
    pages="$(mktemp)"
    trap 'rm -f "${pages}"' EXIT
    node "${central}/scripts/list-assets.mjs" --site . --directory "${directory}" --pages-only >"${pages}"
    if [[ ! -s "${pages}" ]]; then
      echo "No published HTML in \"${directory}\"."
      exit 0
    fi
    echo "lychee on $(wc -l <"${pages}") page(s), configuration: ${config}"
    lychee --config "${config}" --root-dir "$(cd "${directory}" && pwd)" --files-from "${pages}"
    ;;
  *)
    echo "Unknown check: ${check}" >&2
    exit 2
    ;;
esac
