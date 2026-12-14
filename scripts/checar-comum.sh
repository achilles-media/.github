#!/usr/bin/env bash
# Checagens comuns a todas as variações.
#
#   checar-comum.sh segredos   <raiz do repositório>   gitleaks em todos os commits até o HEAD
#   checar-comum.sh fluxos     <raiz do repositório>   actionlint e zizmor nos fluxos (e ações) em .github
#   checar-comum.sh publicacao <pasta do site>         wrangler deploy --dry-run (não publica, não pede login)
#   checar-comum.sh em-dia     <pasta do site> <pasta publicada> <comando>
#                                                      roda o comando e reprova se a pasta publicada mudar
#
# actionlint e zizmor usam a configuração padrão (config/ deste repositório);
# se o repositório tiver .github/actionlint.yaml ou .github/zizmor.yml, vale a dele.
set -euo pipefail

central="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
checagem="${1:?informe a checagem: segredos, fluxos, publicacao ou em-dia}"
pasta="${2:?informe a pasta}"

case "${checagem}" in
  segredos)
    # Histórico completo: uma chave apagada num commit seguinte continua vazada.
    if [[ "$(git -C "${pasta}" rev-parse --is-shallow-repository)" == "true" ]]; then
      echo "ERRO: o repositório foi baixado sem o histórico completo (use fetch-depth: 0)" >&2
      exit 1
    fi
    gitleaks git --no-banner --redact --log-opts=HEAD "${pasta}"
    ;;
  fluxos)
    cd "${pasta}"
    if [[ ! -d .github/workflows ]]; then
      echo "ERRO: ${pasta}/.github/workflows não existe" >&2
      exit 1
    fi
    config_actionlint="${central}/config/actionlint.yaml"
    [[ -f .github/actionlint.yaml ]] && config_actionlint=".github/actionlint.yaml"
    config_zizmor="${central}/config/zizmor.yml"
    [[ -f .github/zizmor.yml ]] && config_zizmor=".github/zizmor.yml"
    falhou=0
    echo "actionlint, configuração: ${config_actionlint}"
    actionlint -config-file "${config_actionlint}" || falhou=1
    echo "zizmor, configuração: ${config_zizmor}"
    # --offline: sem rede e sem token; só as auditorias que leem os arquivos.
    zizmor --offline --no-progress --config "${config_zizmor}" .github || falhou=1
    exit "${falhou}"
    ;;
  publicacao)
    cd "${pasta}"
    # Sem token no ambiente: se o Wrangler precisasse de login, falharia em vez de publicar.
    env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_API_KEY -u CLOUDFLARE_EMAIL \
      CI=true WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true \
      npx --no-install wrangler deploy --dry-run
    ;;
  em-dia)
    publicada="${3:?informe a pasta publicada}"
    comando="${4:?informe o comando de build}"
    cd "${pasta}"
    echo "Rodando: ${comando}"
    bash -euo pipefail -c "${comando}"
    mudancas="$(git status --porcelain -- "${publicada}")"
    if [[ -n "${mudancas}" ]]; then
      echo "ERRO: \"${publicada}\" não está em dia com a fonte. Rode \"${comando}\" e faça commit do resultado:" >&2
      echo "${mudancas}" >&2
      git --no-pager diff --stat -- "${publicada}" >&2
      exit 1
    fi
    echo "OK: \"${publicada}\" está em dia com a fonte."
    ;;
  *)
    echo "Checagem desconhecida: ${checagem}" >&2
    exit 2
    ;;
esac
