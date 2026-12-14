#!/usr/bin/env bash
# Checagens da variação estática. Rode da pasta do site.
#
#   checar-estatico.sh html    <pasta da fonte>      lint de HTML (html-validate)
#   checar-estatico.sh formato <pasta da fonte>      formatação de HTML (Prettier)
#   checar-estatico.sh biome   <pasta da fonte>      lint e formatação de CSS, JS e JSON (Biome)
#   checar-estatico.sh links   <pasta publicada>     links e arquivos internos (lychee, sem rede)
#
# Só entram arquivos que estão no git (node_modules e sobras locais ficam de
# fora). A configuração é a padrão, em config/ deste repositório; se o site
# tiver a sua na raiz (biome.json[c], .htmlvalidate.json, .prettierrc.json,
# lychee.toml), vale a do site.
set -euo pipefail

central="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="${central}/node_modules/.bin"
checagem="${1:?informe a checagem: html, formato, biome ou links}"
pasta="${2:?informe a pasta}"

if [[ ! -d "${pasta}" ]]; then
  echo "ERRO: a pasta \"${pasta}\" não existe" >&2
  exit 1
fi

# Arquivos HTML da pasta que estão no git, em lista separada por NUL.
html_no_git() {
  git ls-files -z -- "${pasta}" | grep -zE '\.html?$' || true
}

case "${checagem}" in
  html)
    config="${central}/config/htmlvalidate.json"
    [[ -f .htmlvalidate.json ]] && config=".htmlvalidate.json"
    mapfile -d '' arquivos < <(html_no_git)
    if ((${#arquivos[@]} == 0)); then
      echo "Nenhum HTML em \"${pasta}\"."
      exit 0
    fi
    echo "html-validate em ${#arquivos[@]} arquivo(s), configuração: ${config}"
    "${bin}/html-validate" --config "${config}" -- "${arquivos[@]}"
    ;;
  formato)
    config="${central}/config/prettierrc.json"
    [[ -f .prettierrc.json ]] && config=".prettierrc.json"
    mapfile -d '' arquivos < <(html_no_git)
    if ((${#arquivos[@]} == 0)); then
      echo "Nenhum HTML em \"${pasta}\"."
      exit 0
    fi
    echo "Prettier em ${#arquivos[@]} arquivo(s), configuração: ${config}"
    "${bin}/prettier" --config "${config}" --ignore-path .prettierignore --check -- "${arquivos[@]}"
    ;;
  biome)
    if [[ -f biome.json || -f biome.jsonc ]]; then
      echo "Biome com a configuração do site"
      "${bin}/biome" ci --error-on-warnings --no-errors-on-unmatched "${pasta}"
    else
      echo "Biome com a configuração padrão"
      "${bin}/biome" ci --error-on-warnings --no-errors-on-unmatched --config-path="${central}/config" "${pasta}"
    fi
    ;;
  links)
    config="${central}/config/lychee.toml"
    [[ -f lychee.toml ]] && config="lychee.toml"
    paginas="$(mktemp)"
    trap 'rm -f "${paginas}"' EXIT
    # Só as páginas que vão ao ar (mesma lista do passo de publicados).
    node "${central}/scripts/lista-publicados.mjs" --site . --pasta "${pasta}" --so-paginas >"${paginas}"
    if [[ ! -s "${paginas}" ]]; then
      echo "Nenhuma página HTML publicada em \"${pasta}\"."
      exit 0
    fi
    echo "lychee em $(wc -l <"${paginas}") página(s), configuração: ${config}"
    lychee --config "${config}" --root-dir "$(cd "${pasta}" && pwd)" --files-from "${paginas}"
    ;;
  *)
    echo "Checagem desconhecida: ${checagem}" >&2
    exit 2
    ;;
esac
