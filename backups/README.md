# Backups mensais criptografados

O workflow **Backup mensal criptografado** (aba Actions) guarda aqui, no dia 1
de cada mês, um arquivo `backup-AAAA-MM.sql.gz.enc`.

- O arquivo é criptografado com AES-256 e a senha do segredo
  `BACKUP_PASSPHRASE`. Sem a senha, ele não pode ser lido — por isso pode
  ficar neste repositório público.
- **Guarde a senha do backup fora do GitHub** (gerenciador de senhas/cofre).
  Se perder a senha, o backup é irrecuperável.
- Para restaurar: veja `scripts/restaurar-backup.sh` e a seção de backup do
  README principal.
