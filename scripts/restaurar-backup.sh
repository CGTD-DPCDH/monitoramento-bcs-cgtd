#!/usr/bin/env bash
# Restaura um backup mensal criptografado no banco do Supabase.
#
# Uso:
#   BACKUP_PASSPHRASE='sua-senha' SUPABASE_DB_URL='postgresql://...' \
#     ./scripts/restaurar-backup.sh backups/backup-2027-01.sql.gz.enc
#
# ATENÇÃO: restaurar SOBRESCREVE as tabelas do painel (perfis, bases,
# status, links, auditoria). Faça um backup novo antes, se possível.
# Requer: openssl, gzip e psql instalados (ou rode dentro do Docker,
# como no workflow de backup).
set -euo pipefail

arquivo="${1:?Informe o arquivo de backup .sql.gz.enc}"
: "${BACKUP_PASSPHRASE:?Defina BACKUP_PASSPHRASE com a senha do backup}"
: "${SUPABASE_DB_URL:?Defina SUPABASE_DB_URL com a conexão do banco}"

echo "Arquivo: $arquivo"
echo "Isto vai sobrescrever os dados atuais do painel. Ctrl+C para cancelar."
read -r -p "Digite RESTAURAR para continuar: " confirmacao
[ "$confirmacao" = "RESTAURAR" ] || { echo "Cancelado."; exit 1; }

openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
    -pass env:BACKUP_PASSPHRASE -in "$arquivo" \
  | gunzip \
  | psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1

echo "Restauração concluída. Confira o painel e a auditoria."
