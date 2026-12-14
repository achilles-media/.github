#!/usr/bin/env bash
# Baixa uma ferramenta do CI na versão travada, confere o SHA-256 do pacote e
# a deixa no PATH dos passos seguintes. Para atualizar uma ferramenta, troque a
# versão e o hash juntos (o hash vem da página de releases do projeto).
#
# Uso: instalar-ferramenta.sh <gitleaks|actionlint|zizmor|lychee>...
set -euo pipefail

destino="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ferramentas-ci"
mkdir -p "${destino}"

instalar() {
  local nome="$1" url sha membro
  case "${nome}" in
    gitleaks)
      url="https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz"
      sha="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
      membro="gitleaks"
      ;;
    actionlint)
      url="https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz"
      sha="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
      membro="actionlint"
      ;;
    zizmor)
      url="https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz"
      sha="3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43"
      membro="zizmor"
      ;;
    lychee)
      url="https://github.com/lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-x86_64-unknown-linux-gnu.tar.gz"
      sha="1f4e0ef7f6554a6ed33dd7ac144fb2e1bbed98598e7af973042fc5cd43951c9a"
      membro="lychee-x86_64-unknown-linux-gnu/lychee"
      ;;
    *)
      echo "Ferramenta desconhecida: ${nome}" >&2
      return 2
      ;;
  esac

  local pacote="${destino}/${nome}.tar.gz"
  curl -fsSL --retry 3 -o "${pacote}" "${url}"
  echo "${sha}  ${pacote}" | sha256sum --check --quiet
  tar -xzf "${pacote}" -C "${destino}" --strip-components="$(awk -F/ '{print NF-1}' <<<"${membro}")" "${membro}"
  rm -f "${pacote}"
  echo "Instalado: ${nome} em ${destino}"
}

for ferramenta in "$@"; do
  instalar "${ferramenta}"
done

if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "${destino}" >>"${GITHUB_PATH}"
fi
