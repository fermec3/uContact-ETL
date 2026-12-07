#!/usr/bin/env bash
# A chave fica em ~/.config/geus/ucontact.env (permissão 600), fora desta pasta.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
ARQ_ENV="${GEUS_ENV:-$HOME/.config/geus/ucontact.env}"
[ -r "$ARQ_ENV" ] || { echo "$(date '+%F %T') arquivo $ARQ_ENV não encontrado" >> coleta.log; exit 1; }
set -a; . "$ARQ_ENV"; set +a
python3 coleta.py > /dev/null 2>> coleta-erros.log
