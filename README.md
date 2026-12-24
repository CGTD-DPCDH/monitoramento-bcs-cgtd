# Monitoramento das BCS — CGTD (GitHub Pages + Supabase, 100% gratuito)

Painel restrito das Bases Comunitárias de Segurança da Bahia, acessível pela
internet **somente para pessoas convidadas** da equipe do CGTD:

| Pessoa | Papel | Como acessa |
|---|---|---|
| Ten Seara | **Administrador** (todos os acessos) | Matrícula + senha |
| Sd Daniela | **Editora** (edita dados, gera/revoga link) | Matrícula + senha |
| TC Muniz | **Visualizador** (somente leitura) | Link compartilhado pelo administrador ou pela editora |

Com **auditoria completa**: quem acessou, quando, e o que fez (logins,
alterações de status base a base, links gerados/revogados e acessos pelo
link). A tela de auditoria é visível só para o administrador.

**Custo: R$ 0.** Site no GitHub Pages (plano gratuito) + banco/login no
Supabase (plano gratuito). Sem cartão de crédito. Os limites e cuidados do
plano gratuito estão no fim deste README — leia antes de publicar.

> ⚠️ **Regras de ouro de segurança**
> 1. A chave **`service_role`** do Supabase **nunca** vai para o site, para o
>    GitHub ou para mensagens. Ela só existe dentro das Edge Functions.
> 2. Matrículas e senhas **não** são enviadas por chat/e-mail. Senha
>    temporária se entrega pessoalmente e a pessoa troca no primeiro acesso.
> 3. O repositório gratuito do GitHub é **público**: o código fica visível,
>    mas os dados só saem do Supabase para quem estiver logado e autorizado
>    (regras de segurança no banco). Por isso o backup mensal é criptografado.

---

## Como funciona (resumo)

- **GitHub Pages** publica o site estático (`index.html`, `css/`, `js/`).
- **Supabase** guarda login (Auth), dados (Postgres), permissões (RLS —
  regras de segurança por linha) e auditoria (gatilhos no banco).
- A **matrícula** vira internamente um e-mail técnico
  (`<matricula>@cgtd.local`, minúsculas, sem acentos/símbolos). A pessoa
  digita só matrícula e senha; ninguém recebe e-mail nesse endereço.
- O **link do visualizador** contém um token aleatório forte depois do `#`
  (não vai para logs de servidor). No banco fica só o **hash** do token,
  com validade (padrão 30 dias) e revogação imediata. Quem abre o link vê o
  painel em modo leitura, com o selo “Acesso de visualização”, e cada
  acesso é registrado na auditoria.
- **Keep-alive**: rotina diária no GitHub Actions consulta o banco para o
  projeto gratuito não pausar por inatividade.
- **Backup mensal criptografado** automático (dia 1) na pasta `backups/`.

Estrutura do projeto:

```
index.html                  site (login + painel)
css/estilo.css              tema claro azul/branco
js/config.js                ← você preenche URL + chave pública do Supabase
js/app.js                   lógica do painel
assets/                     logomarcas DPCDH e PMBA
supabase/schema.sql         banco completo (tabelas, RLS, auditoria, dados iniciais)
supabase/functions/
  visualizador/             valida o link e entrega dados somente leitura
  admin-usuarios/           criar/desativar/redefinir senha (só administrador)
.github/workflows/
  keep-alive.yml            consulta diária (não pausar)
  backup-mensal.yml         backup mensal criptografado
  sincronizar-planilhas.yml sincronização das planilhas (30 em 30 min)
scripts/restaurar-backup.sh restauração do backup
scripts/sincronizar-planilhas.py Drive -> Supabase (a cada 30 min)
backups/                    backups mensais (.sql.gz.enc)
```

---

## Passo 1 — Criar o projeto no Supabase (gratuito)

1. Acesse [supabase.com](https://supabase.com), crie a conta (pode entrar com
   o GitHub) e clique em **New project**.
2. Nome sugerido: `monitoramento-bcs-cgtd`. Crie uma **senha do banco**
   forte e guarde no seu cofre de senhas (ela será usada no backup).
   Região: a mais próxima do Brasil disponível (ex.: South America/São Paulo).
   Plano: **Free**.
3. Aguarde o projeto ficar pronto (alguns minutos).

### 1.1 Criar o banco

1. No menu lateral, abra **SQL Editor** → **New query**.
2. Cole **todo** o conteúdo de `supabase/schema.sql` e clique em **Run**.
   Deve terminar sem erro. (Rodar de novo não apaga dados.)
3. Confira o placar inicial (opcional): no SQL Editor, rode o `select`
   comentado no fim do arquivo. Esperado: **18 ativas, 10 completas,
   8 com pendência** (novembro/2026).

### 1.2 Fechar o cadastro público

O painel é só para convidados: ninguém pode se cadastrar sozinho.

1. **Authentication → Providers → Email**: deixe o provedor de e-mail ativo,
   mas **desative “Allow new users to sign up”** (permitir novos cadastros).
2. Em **Authentication → Settings** (ou Providers), desative também a
   confirmação por e-mail se ela estiver exigindo clique em link — os
   usuários são criados já confirmados pelo administrador.

### 1.3 Publicar as Edge Functions

São duas funções: `visualizador` e `admin-usuarios`.

**Jeito mais simples (pelo painel):**

1. Menu lateral → **Edge Functions** → **Deploy a new function** →
   **Via Editor**.
2. Nome: `visualizador`. Apague o conteúdo de exemplo, cole o conteúdo de
   `supabase/functions/visualizador/index.ts` e clique em **Deploy**.
3. Repita para `admin-usuarios` com
   `supabase/functions/admin-usuarios/index.ts`.
4. **Importante:** na função `visualizador`, abra os detalhes/configurações
   e **desligue “Verify JWT”** (o visualizador não tem login; quem autentica
   é o token validado dentro da função). Na `admin-usuarios`, deixe
   **ligado**.

**Jeito pela linha de comando (opcional, para quem usa terminal):**

```bash
npm install -g supabase
supabase login
supabase link --project-ref SEU_PROJECT_REF
supabase functions deploy visualizador --no-verify-jwt
supabase functions deploy admin-usuarios
```

> As chaves `SUPABASE_URL`, `SUPABASE_ANON_KEY` e
> `SUPABASE_SERVICE_ROLE_KEY` já existem dentro das funções — você não
> precisa colar nenhuma chave nelas.

### 1.4 Criar o primeiro administrador (Ten Seara)

O primeiro usuário nasce manualmente; os demais são criados pela tela
**Administração** do painel.

1. **Authentication → Users → Add user → Create new user**.
   - E-mail: `<sua-matricula>@cgtd.local`
     (matrícula em minúsculas, sem acentos nem símbolos; ex.: matrícula
     `30.123.456-7` → `30.123.456-7@cgtd.local` — ponto e hífen podem ficar;
     espaços e barras saem).
   - Senha: uma senha forte, só sua.
   - Marque **Auto Confirm User**.
2. Copie o **UUID** do usuário criado (coluna ID na lista de usuários).
3. No **SQL Editor**, rode (trocando os valores):

```sql
insert into public.perfis (id, matricula, nome, papel, ativo, trocar_senha)
values ('COLE-O-UUID-AQUI', 'SUA-MATRICULA', 'Ten Seara', 'administrador', true, false);
```

A matrícula aqui deve ser **exatamente** a que você digitará no login
(a conversão para e-mail técnico é automática).

---

## Passo 2 — Publicar o site no GitHub Pages (gratuito)

1. Acesse [github.com](https://github.com), crie a conta (se ainda não tiver)
   e clique em **New repository**.
   - Nome sugerido: `monitoramento-bcs-cgtd`
   - Visibilidade: **Public** (o Pages gratuito exige repositório público;
     os dados continuam protegidos pelo login — veja as regras de ouro).
   - Não marque “Add a README” (o projeto já tem um).
2. Suba os arquivos deste pacote para o repositório. Jeitos:
   - **Pela página do GitHub:** “uploading an existing file” e arraste
     **todo o conteúdo** da pasta do projeto (incluindo as pastas ocultas
     `.github/` — se o arrastar não levar pastas ocultas, crie os dois
     arquivos de workflow manualmente em `.github/workflows/`).
   - **Pelo terminal:** `git init`, `git add .`, `git commit`,
     `git remote add origin …`, `git push -u origin main`.
3. Antes ou depois de subir, preencha **`js/config.js`** com os dados do
   Supabase (**Settings → API**):
   - `SUPABASE_URL` = **Project URL**
   - `SUPABASE_ANON_KEY` = chave **anon public**
   Nunca cole a `service_role`.
4. Ative o Pages: repositório → **Settings → Pages** →
   **Source: Deploy from a branch** → Branch: **main**, pasta **/ (root)** →
   **Save**.
5. Em alguns minutos o site estará em
   `https://SEU-USUARIO.github.io/monitoramento-bcs-cgtd/`.
   Abra e faça login com sua matrícula e senha.

Se aparecer a tela **“Configuração pendente”**, o `js/config.js` ainda está
com os textos de exemplo — preencha e envie a alteração ao GitHub.

---

## Passo 3 — Configurar keep-alive e backup (GitHub Actions)

No repositório: **Settings → Secrets and variables → Actions**.

**Variável** (aba Variables → New repository variable):

| Nome | Valor |
|---|---|
| `SUPABASE_URL` | Project URL (a mesma do `config.js`) |

**Segredos** (aba Secrets → New repository secret):

| Nome | Valor |
|---|---|
| `SUPABASE_ANON_KEY` | chave **anon public** |
| `SUPABASE_DB_URL` | conexão do banco (veja abaixo) |
| `BACKUP_PASSPHRASE` | senha forte do backup — guarde também fora do GitHub |

Para pegar o `SUPABASE_DB_URL`: no Supabase, botão **Connect** (topo do
projeto) → **Session pooler** → copie a URI e troque `[YOUR-PASSWORD]` pela
senha do banco criada no Passo 1. Formato parecido com:
`postgresql://postgres.abcdefgh:SUA-SENHA@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`

Depois, teste na aba **Actions** do repositório:

1. **Keep-alive do Supabase → Run workflow** — deve terminar verde.
2. **Backup mensal criptografado → Run workflow** — deve criar
   `backups/backup-AAAA-MM.sql.gz.enc` no repositório.

O backup roda sozinho todo **dia 1**. Para virar **trimestral**, edite
`.github/workflows/backup-mensal.yml` e troque o cron para
`"23 6 1 */3 *"`.

---

## Passo 4 — Cadastrar a editora e gerar o link do visualizador

1. Entre no painel como administrador → aba **Administração** →
   cadastre a **Sd Daniela** (matrícula, nome, papel **Editor**, senha
   temporária forte). Entregue a senha temporária **pessoalmente**; no
   primeiro acesso ela será obrigada a trocar.
2. Aba **Link do visualizador** → rótulo `TC Muniz`, validade (ex.: 30 dias)
   → **Gerar novo link** → **Copie na hora** (o link só aparece uma vez) e
   envie ao TC Muniz por canal seguro.
3. Para encerrar um acesso: aba **Link do visualizador → Revogar**. O efeito
   é imediato. Links vencidos também param de funcionar sozinhos.

A Sd Daniela, como editora, também pode gerar/revogar links e editar os
status. Ela **não** vê a auditoria nem gerencia usuários.

---

## Passo 5 — Sincronização automática das planilhas (Drive → painel)

Com este passo, o painel se atualiza sozinho: a cada **30 minutos** o
GitHub lê as planilhas da pasta **PLANILHAS BCS - MONITORAMENTO** no
Google Drive, calcula o status de cada BCS/mês pelos critérios do CGTD
e grava no Supabase. Quando um comandante preenche a planilha, o chip
correspondente muda no painel em até ~30 minutos — sem ninguém digitar
nada no site. A sincronização **nunca apaga dados** e cada alteração
fica registrada na auditoria.

Critérios aplicados (os mesmos da conferência manual):

- **Visitas:** os 5 campos numéricos (residenciais, institucionais,
  comerciais, solidárias e reuniões) **e** a justificativa preenchidos;
  `0` conta como preenchido, branco é pendência. Na planilha atual a
  coluna de justificativa só existe de setembro em diante — nos meses
  sem essa coluna, cobram-se só os 5 campos.
- **Projetos/Ações:** linha **em andamento** (coluna "EM ANDAMENTO" =
  Sim e "CONCLUÍDO" diferente de Sim) sem lançamento numérico no mês é
  pendência (`0` conta como lançamento). Linha concluída não é cobrada.
  Nenhuma linha cadastrada é pendência de cadastro (regulariza com uma
  linha "NÃO SE APLICA" lançando `0`). Linha não concluída com o status
  em branco é tratada como em andamento, para não esconder pendência.
- **Águas Claras** (desativada) fica fora do placar.
- Sincroniza de janeiro até o mês corrente; em janeiro, inclui também
  dezembro do ano anterior (fechamento). Meses futuros não viram
  pendência.

### 5.1 Criar a conta de serviço no Google Cloud (gratuito)

É uma "conta robô" só de leitura, para o GitHub ler a pasta do Drive.

1. Acesse [console.cloud.google.com](https://console.cloud.google.com)
   com a conta Google institucional e crie um projeto (ex.:
   `monitoramento-bcs-cgtd`). Não precisa ativar faturamento.
2. No menu, **APIs e serviços → Biblioteca** → procure **Google Drive
   API** → **Ativar**.
3. **APIs e serviços → Credenciais → Criar credenciais → Conta de
   serviço**. Nome sugerido: `sincronizacao-planilhas`. Não precisa dar
   nenhum papel (permissão) no projeto — clique em **Continuar** e
   **Concluir**.
4. Na lista de contas de serviço, clique na criada → aba **Chaves** →
   **Adicionar chave → Criar nova chave → JSON → Criar**. Um arquivo
   `.json` será baixado: é a chave da conta robô. Guarde bem e **não**
   envie por chat/e-mail nem coloque no repositório.
5. Anote o **e-mail da conta de serviço** (algo como
   `sincronizacao-planilhas@monitoramento-bcs-cgtd.iam.gserviceaccount.com`),
   visível na lista de contas de serviço e dentro do arquivo JSON
   (campo `client_email`).

### 5.2 Compartilhar a pasta do Drive com a conta robô

1. No Google Drive, clique com o botão direito na pasta **PLANILHAS BCS
   - MONITORAMENTO** → **Compartilhar**.
2. Cole o e-mail da conta de serviço, permissão **Leitor** (somente
   leitura), desmarque "Notificar pessoas" se aparecer, e confirme.

A conta robô passa a enxergar somente essa pasta e o conteúdo dela —
nada mais do Drive.

### 5.3 Cadastrar os segredos no GitHub

No repositório: **Settings → Secrets and variables → Actions** → aba
**Secrets** → **New repository secret**, um de cada vez:

| Nome | Valor |
|---|---|
| `GOOGLE_SERVICE_ACCOUNT_JSON` | **Todo o conteúdo** do arquivo JSON baixado no passo 5.1 (abra o arquivo, copie tudo e cole) |
| `SUPABASE_SERVICE_ROLE_KEY` | Chave **service_role** do Supabase: painel do projeto → **Settings → API** → chave `service_role` (clique em revelar e copie) |

A variável `SUPABASE_URL` já existe (Passo 3). Opcional: variável
`DRIVE_FOLDER_ID` com o id da pasta, se um dia a pasta mudar — sem ela,
o script usa a pasta atual do CGTD.

> ⚠️ A chave JSON e a `service_role` são senhas mestras dos seus dados.
> Elas só podem existir nesses **segredos do GitHub** (que ninguém lê
> depois de salvos). Nunca as coloque no código, no site, em planilhas
> ou em mensagens. Depois de colar o JSON no segredo, apague o arquivo
> baixado do computador ou guarde-o num cofre de senhas.

### 5.4 Testar

1. No repositório, aba **Actions** → **Sincronizar planilhas das BCS** →
   **Run workflow** → **Run workflow**.
2. Aguarde terminar **verde** e abra o log: ele lista, base a base e
   mês a mês, o status calculado (V/P/A) e o motivo de cada pendência
   (campo faltando ou projeto/ação sem lançamento).
3. Abra o painel e confira se os chips batem com as planilhas.
4. Daí em diante roda sozinho a cada 30 minutos. Se faltar alguma
   planilha na pasta, a execução termina em vermelho com a lista do que
   falta — e **nada é gravado**, para não sujar o painel com dados
   parciais.

Observação: os chips continuam editáveis manualmente no painel, mas a
próxima sincronização (≤ 30 min) sobrescreve com o que estiver nas
planilhas — a planilha é a fonte oficial.

---

## Uso no dia a dia

- **Mês de referência:** seletores de mês/ano no topo. Para abrir um mês
  novo, selecione o mês e clique em **Criar este mês** (todas as bases
  ativas entram como “não verificado”). Depois, na aba **Bases por CPR**,
  clique nos chips **V/P/A** para alternar
  preenchido → pendente → não verificado. Cada alteração fica registrada na
  auditoria com antes → depois.
- **Mensagens:** aba **Alertas** gera as 4 mensagens da cadência
  (dia 27, último dia, dia 2, dia 4; prazo dia 5) a partir das pendências do
  mês selecionado — é só **Copiar texto** e lançar no grupo dos comandantes.
- **Auditoria:** aba **Auditoria** (só administrador) com filtros por
  pessoa, ação e período, e **Exportar CSV**.

---

## Backup e restauração

- **Automático:** mensal, criptografado, em `backups/` (Passo 3).
- **Manual:** aba Actions → **Backup mensal criptografado → Run workflow**.
- **Restaurar** (sobrescreve os dados atuais — use com cuidado):

```bash
BACKUP_PASSPHRASE='senha-do-backup' \
SUPABASE_DB_URL='postgresql://...' \
./scripts/restaurar-backup.sh backups/backup-2027-01.sql.gz.enc
```

O backup cobre as tabelas do painel (perfis, comandos, bases, status,
links, auditoria). Os logins do Auth, se um dia se perderem, são recriados
pelo administrador na tela de Administração.

---

## Checklist de testes de segurança (faça após publicar)

- [ ] Abrir o site sem login mostra só a tela de login (nenhum dado).
- [ ] Matrícula/senha erradas não entram; mensagem genérica, sem dizer qual errou.
- [ ] Cadastro público desativado: não existe caminho de “criar conta” no site
      nem pela API do Supabase.
- [ ] Editora entra, edita um status e gera link; **não** vê Administração
      nem Auditoria, e não consegue ler a auditoria nem por fora da tela
      (o banco bloqueia).
- [ ] Link do visualizador abre somente leitura, com selo de visualização,
      sem botões de edição; o acesso aparece na auditoria.
- [ ] Link **revogado** e link **expirado** não abrem.
- [ ] No banco (Table Editor → `links_visualizador`), só existe
      `token_hash` — o token do link **não** aparece em lugar nenhum.
- [ ] Nenhuma chave `service_role` no repositório (busque por
      `service_role` no GitHub: só deve aparecer em comentários/README).
- [ ] Backup manual gerado e arquivo `.enc` presente em `backups/`;
      senha do backup guardada fora do GitHub.
- [ ] Usuário desativado perde o acesso na hora.

---

## Limites do plano gratuito (e como o projeto convive com eles)

- **Supabase Free:** banco de 500 MB, 50 mil usuários ativos/mês, 5 GB de
  tráfego — muito acima do uso de 3 pessoas. Dois cuidados:
  - **Pausa por inatividade:** projeto gratuito pausa após ~1 semana sem
    atividade no banco. O keep-alive diário resolve; se pausar mesmo assim,
    os dados não se perdem — retome em **Supabase → seu projeto → Resume**
    (janela de até 1 ano) e o site volta.
  - **Sem backup automático:** resolvido pelo backup mensal criptografado.
- **GitHub Pages gratuito:** repositório público (código visível, dados
  protegidos pelo login) e endereço `usuario.github.io/...`. Domínio
  próprio é opcional e pago à parte; não é necessário.
- Se um dia quiserem garantia institucional de disponibilidade/backup, é só
  migrar o Supabase para o plano Pro — **sem mudar nada do sistema**.

## Problemas comuns

- **“Configuração pendente”** → preencha `js/config.js` (Passo 2.3).
- **Login sempre falha** → confira a matrícula cadastrada em
  **Administração/Table Editor → perfis** e se o e-mail técnico do usuário
  (Authentication → Users) corresponde à matrícula convertida.
- **Link do visualizador não abre** → confira se a função `visualizador`
  está publicada com **Verify JWT desligado** e se o link não expirou/foi
  revogado.
- **Site fora do ar de repente** → provavelmente o Supabase pausou; retome
  o projeto (acima) e confira o workflow de keep-alive na aba Actions.
