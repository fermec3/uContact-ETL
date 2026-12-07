#!/usr/bin/env bash
# Roda a coleta incremental. Chamado pelo cron a cada 15 min (veja AGENDAMENTO-UBUNTU.txt).
# A chave fica em ~/.config/geus/ucontact.env (permissão 600), fora desta pasta.
# O próprio coleta.py registra tudo em coleta.log (com rotação); aqui só guardamos
# erros inesperados do Python em coleta-erros.log.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
ARQ_ENV="${GEUS_ENV:-$HOME/.config/geus/ucontact.env}"
[ -r "$ARQ_ENV" ] || { echo "$(date '+%F %T') arquivo $ARQ_ENV não encontrado" >> coleta.log; exit 1; }
set -a; . "$ARQ_ENV"; set +a
python3 coleta.py > /dev/null 2>> coleta-erros.log
