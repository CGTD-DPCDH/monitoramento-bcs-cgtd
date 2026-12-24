-- ============================================================================
-- Monitoramento das BCS — CGTD/DPCDH/PMBA
-- Schema completo para Supabase (plano gratuito)
--
-- Como usar: Supabase > SQL Editor > cole TODO este arquivo > Run.
-- Pode ser executado mais de uma vez (idempotente): tabelas, políticas,
-- funções e dados iniciais usam "if not exists" / "on conflict do nothing"
-- ou são recriados com segurança. NÃO apaga dados já lançados.
--
-- Segurança: RLS ativado em todas as tabelas. O papel "anon" (visitante sem
-- login) só lê a tabela "saude" (keep-alive). Todo o resto exige login e
-- perfil ativo (administrador ou editor). A auditoria só é lida pelo
-- administrador. A chave service_role NUNCA vai para o site/GitHub.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- Tabelas
-- ----------------------------------------------------------------------------

create table if not exists public.perfis (
  id uuid primary key references auth.users (id) on delete cascade,
  matricula text not null unique,
  nome text not null,
  papel text not null check (papel in ('administrador', 'editor')),
  ativo boolean not null default true,
  trocar_senha boolean not null default false,
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);

create table if not exists public.comandos (
  id integer primary key,
  nome text not null unique,
  ordem integer not null
);

create table if not exists public.bases (
  id integer primary key,
  comando_id integer not null references public.comandos (id),
  nome text not null,
  unidade text not null,
  comandante text not null default '',
  ativa boolean not null default true,
  ordem integer not null
);

-- Status mensal: uma linha por base/ano/mês.
-- O = preenchido, P = pendente, N = não verificado.
create table if not exists public.status_mensal (
  id bigint generated always as identity primary key,
  base_id integer not null references public.bases (id),
  ano integer not null check (ano between 2020 and 2100),
  mes integer not null check (mes between 1 and 12),
  visitas text not null default 'N' check (visitas in ('O', 'P', 'N')),
  projetos text not null default 'N' check (projetos in ('O', 'P', 'N')),
  acoes text not null default 'N' check (acoes in ('O', 'P', 'N')),
  atualizado_por uuid references auth.users (id),
  atualizado_em timestamptz not null default now(),
  unique (base_id, ano, mes)
);

-- Links de visualizador: guarda SOMENTE o hash SHA-256 do token.
create table if not exists public.links_visualizador (
  id uuid primary key default gen_random_uuid(),
  rotulo text not null default 'Visualizador',
  token_hash text not null unique,
  criado_por uuid references auth.users (id),
  criado_em timestamptz not null default now(),
  expira_em timestamptz not null,
  revogado_em timestamptz,
  ultimo_acesso_em timestamptz,
  acessos integer not null default 0
);

create table if not exists public.auditoria (
  id bigint generated always as identity primary key,
  ator_id uuid,
  ator_rotulo text not null default 'sistema',
  acao text not null,
  entidade text,
  entidade_id text,
  detalhes jsonb not null default '{}'::jsonb,
  criado_em timestamptz not null default now()
);

create index if not exists auditoria_criado_em_idx on public.auditoria (criado_em desc);
create index if not exists auditoria_ator_idx on public.auditoria (ator_id);
create index if not exists status_mensal_periodo_idx on public.status_mensal (ano, mes);

-- Tabela mínima para o keep-alive do GitHub Actions (única leitura pública).
create table if not exists public.saude (
  id integer primary key check (id = 1),
  mensagem text not null default 'ok',
  atualizado_em timestamptz not null default now()
);
insert into public.saude (id) values (1) on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- Funções auxiliares de papel (security definer, escopo mínimo)
-- ----------------------------------------------------------------------------

create or replace function public.meu_papel()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select papel from public.perfis where id = auth.uid() and ativo;
$$;

create or replace function public.eh_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.meu_papel() = 'administrador', false);
$$;

create or replace function public.eh_equipe()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.meu_papel() in ('administrador', 'editor'), false);
$$;

create or replace function public.rotulo_ator(p_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select nome || ' (' || matricula || ' · ' || papel || ')'
       from public.perfis where id = p_id),
    'sistema'
  );
$$;

-- ----------------------------------------------------------------------------
-- RLS + políticas
-- ----------------------------------------------------------------------------

alter table public.perfis enable row level security;
alter table public.comandos enable row level security;
alter table public.bases enable row level security;
alter table public.status_mensal enable row level security;
alter table public.links_visualizador enable row level security;
alter table public.auditoria enable row level security;
alter table public.saude enable row level security;

-- Recria as políticas para o script poder rodar de novo sem erro.
do $$
declare
  p record;
begin
  for p in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('perfis','comandos','bases','status_mensal',
                        'links_visualizador','auditoria','saude')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- perfis: cada um lê o próprio; administrador lê e altera todos.
-- (Criação de usuário é feita pela Edge Function admin-usuarios.)
create policy perfis_ler on public.perfis
  for select to authenticated
  using (id = auth.uid() or public.eh_admin());

create policy perfis_admin_atualizar on public.perfis
  for update to authenticated
  using (public.eh_admin())
  with check (public.eh_admin());

-- comandos e bases: equipe lê; administrador altera.
create policy comandos_ler on public.comandos
  for select to authenticated using (public.eh_equipe());
create policy comandos_admin on public.comandos
  for all to authenticated
  using (public.eh_admin()) with check (public.eh_admin());

create policy bases_ler on public.bases
  for select to authenticated using (public.eh_equipe());
create policy bases_admin on public.bases
  for all to authenticated
  using (public.eh_admin()) with check (public.eh_admin());

-- status_mensal: equipe lê, cria mês e atualiza status. Sem exclusão pela API.
create policy status_ler on public.status_mensal
  for select to authenticated using (public.eh_equipe());
create policy status_inserir on public.status_mensal
  for insert to authenticated with check (public.eh_equipe());
create policy status_atualizar on public.status_mensal
  for update to authenticated
  using (public.eh_equipe()) with check (public.eh_equipe());

-- links_visualizador: nenhuma leitura direta pela API (nem da equipe).
-- Gerar/listar/revogar passa pelas funções RPC abaixo; validar o token
-- passa pela Edge Function "visualizador" (service_role no servidor).
-- Sem políticas = ninguém acessa direto. É proposital.

-- auditoria: somente administrador lê. Ninguém insere/altera pela API;
-- os registros nascem dos gatilhos e das funções security definer.
create policy auditoria_admin_ler on public.auditoria
  for select to authenticated using (public.eh_admin());

-- saude: leitura pública mínima (keep-alive). Nada além disso.
create policy saude_ler on public.saude
  for select to anon, authenticated using (true);

-- Privilégios de tabela (o RLS acima continua valendo por cima deles).
revoke all on public.perfis, public.comandos, public.bases,
  public.status_mensal, public.links_visualizador, public.auditoria,
  public.saude from anon, authenticated;

grant select, update on public.perfis to authenticated;
grant select, insert, update, delete on public.comandos to authenticated;
grant select, insert, update, delete on public.bases to authenticated;
grant select, insert, update on public.status_mensal to authenticated;
grant select on public.auditoria to authenticated;
grant select on public.saude to anon, authenticated;
-- links_visualizador: nenhum grant direto.

-- ----------------------------------------------------------------------------
-- Gatilhos de auditoria
-- ----------------------------------------------------------------------------

create or replace function public.auditar_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base text;
  v_coluna text;
  v_antes text;
  v_depois text;
begin
  select nome into v_base from public.bases where id = new.base_id;
  new.atualizado_por := auth.uid();
  new.atualizado_em := now();

  foreach v_coluna in array array['visitas', 'projetos', 'acoes'] loop
    execute format('select ($1).%I, ($2).%I', v_coluna, v_coluna)
      into v_antes, v_depois using old, new;
    if v_antes is distinct from v_depois then
      insert into public.auditoria (ator_id, ator_rotulo, acao, entidade, entidade_id, detalhes)
      values (
        auth.uid(),
        public.rotulo_ator(auth.uid()),
        'status_alterado',
        'status_mensal',
        new.id::text,
        jsonb_build_object(
          'base', v_base,
          'planilha', v_coluna,
          'ano', new.ano,
          'mes', new.mes,
          'antes', v_antes,
          'depois', v_depois
        )
      );
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists trg_auditar_status on public.status_mensal;
create trigger trg_auditar_status
  before update on public.status_mensal
  for each row execute function public.auditar_status();

create or replace function public.auditar_criacao_mes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return new; -- seed inicial pelo SQL Editor não gera auditoria
  end if;
  insert into public.auditoria (ator_id, ator_rotulo, acao, entidade, entidade_id, detalhes)
  values (
    auth.uid(),
    public.rotulo_ator(auth.uid()),
    'status_criado',
    'status_mensal',
    new.id::text,
    jsonb_build_object('base_id', new.base_id, 'ano', new.ano, 'mes', new.mes,
                       'visitas', new.visitas, 'projetos', new.projetos, 'acoes', new.acoes)
  );
  return new;
end;
$$;

drop trigger if exists trg_auditar_criacao_mes on public.status_mensal;
create trigger trg_auditar_criacao_mes
  after insert on public.status_mensal
  for each row execute function public.auditar_criacao_mes();

create or replace function public.auditar_generico()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return coalesce(new, old); -- seed/SQL Editor não gera auditoria
  end if;
  insert into public.auditoria (ator_id, ator_rotulo, acao, entidade, entidade_id, detalhes)
  values (
    auth.uid(),
    public.rotulo_ator(auth.uid()),
    tg_table_name || '_' || lower(tg_op),
    tg_table_name,
    coalesce((to_jsonb(new) ->> 'id'), (to_jsonb(old) ->> 'id')),
    jsonb_build_object('antes', to_jsonb(old), 'depois', to_jsonb(new))
  );
  return coalesce(new, old);
end;
$$;

-- Bases e perfis: audita alterações (perfis sem expor senha — ela nem fica aqui).
drop trigger if exists trg_auditar_bases on public.bases;
create trigger trg_auditar_bases
  after insert or update or delete on public.bases
  for each row execute function public.auditar_generico();

drop trigger if exists trg_auditar_perfis on public.perfis;
create trigger trg_auditar_perfis
  after insert or update or delete on public.perfis
  for each row execute function public.auditar_generico();

-- ----------------------------------------------------------------------------
-- RPCs (security definer, escopo mínimo)
-- ----------------------------------------------------------------------------

create or replace function public.meu_perfil()
returns table (id uuid, matricula text, nome text, papel text,
               ativo boolean, trocar_senha boolean)
language sql
stable
security definer
set search_path = public
as $$
  select id, matricula, nome, papel, ativo, trocar_senha
  from public.perfis where id = auth.uid();
$$;

-- Registra login/logout/troca de senha do próprio usuário.
create or replace function public.registrar_acesso(p_acao text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or not public.eh_equipe() then
    raise exception 'não autorizado';
  end if;
  if p_acao not in ('login', 'logout', 'senha_alterada') then
    raise exception 'ação inválida';
  end if;
  insert into public.auditoria (ator_id, ator_rotulo, acao)
  values (auth.uid(), public.rotulo_ator(auth.uid()), p_acao);
  if p_acao = 'senha_alterada' then
    update public.perfis set trocar_senha = false, atualizado_em = now()
    where id = auth.uid();
  end if;
end;
$$;

-- Gera link de visualizador. O token em claro é retornado UMA vez;
-- no banco fica só o hash SHA-256.
create or replace function public.gerar_link_visualizador(
  p_rotulo text default 'Visualizador',
  p_dias integer default 30
)
returns table (id uuid, token text, expira_em timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token text;
  v_id uuid;
  v_expira timestamptz;
begin
  if not public.eh_equipe() then
    raise exception 'não autorizado';
  end if;
  if p_dias is null or p_dias < 1 or p_dias > 365 then
    raise exception 'validade deve ser de 1 a 365 dias';
  end if;
  v_token := encode(gen_random_bytes(32), 'hex');
  v_expira := now() + make_interval(days => p_dias);
  insert into public.links_visualizador (rotulo, token_hash, criado_por, expira_em)
  values (
    coalesce(nullif(trim(p_rotulo), ''), 'Visualizador'),
    encode(digest(v_token, 'sha256'), 'hex'),
    auth.uid(),
    v_expira
  )
  returning links_visualizador.id into v_id;

  insert into public.auditoria (ator_id, ator_rotulo, acao, entidade, entidade_id, detalhes)
  values (auth.uid(), public.rotulo_ator(auth.uid()), 'link_visualizador_criado',
          'links_visualizador', v_id::text,
          jsonb_build_object('rotulo', p_rotulo, 'expira_em', v_expira));

  return query select v_id, v_token, v_expira;
end;
$$;

create or replace function public.listar_links_visualizador()
returns table (id uuid, rotulo text, criado_por_rotulo text, criado_em timestamptz,
               expira_em timestamptz, revogado_em timestamptz,
               ultimo_acesso_em timestamptz, acessos integer)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.eh_equipe() then
    raise exception 'não autorizado';
  end if;
  return query
    select l.id, l.rotulo, public.rotulo_ator(l.criado_por), l.criado_em,
           l.expira_em, l.revogado_em, l.ultimo_acesso_em, l.acessos
    from public.links_visualizador l
    order by l.criado_em desc;
end;
$$;

create or replace function public.revogar_link_visualizador(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.eh_equipe() then
    raise exception 'não autorizado';
  end if;
  update public.links_visualizador
  set revogado_em = now()
  where id = p_id and revogado_em is null;
  if not found then
    raise exception 'link não encontrado ou já revogado';
  end if;
  insert into public.auditoria (ator_id, ator_rotulo, acao, entidade, entidade_id)
  values (auth.uid(), public.rotulo_ator(auth.uid()), 'link_visualizador_revogado',
          'links_visualizador', p_id::text);
end;
$$;

revoke all on function public.meu_perfil() from public, anon;
revoke all on function public.registrar_acesso(text) from public, anon;
revoke all on function public.gerar_link_visualizador(text, integer) from public, anon;
revoke all on function public.listar_links_visualizador() from public, anon;
revoke all on function public.revogar_link_visualizador(uuid) from public, anon;
grant execute on function public.meu_perfil() to authenticated;
grant execute on function public.registrar_acesso(text) to authenticated;
grant execute on function public.gerar_link_visualizador(text, integer) to authenticated;
grant execute on function public.listar_links_visualizador() to authenticated;
grant execute on function public.revogar_link_visualizador(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- Dados iniciais (seed) — comandos, bases e status de novembro/2026
-- ----------------------------------------------------------------------------

insert into public.comandos (id, nome, ordem) values
  (1, 'CPRC-A', 1),
  (2, 'CPRC-BTS', 2),
  (3, 'CPRC-C', 3),
  (4, 'CPRMS', 4),
  (5, 'Leste – Feira de Santana', 5),
  (6, 'Sul – Itabuna', 6),
  (7, 'Sudoeste – Vitória da Conquista', 7),
  (8, 'Oeste – Barreiras', 8),
  (9, 'Extremo Sul – Porto Seguro', 9)
on conflict (id) do nothing;

insert into public.bases (id, comando_id, nome, unidade, comandante, ativa, ordem) values
  (1,  1, 'Calabar', '41ª CIPM', 'Cap Braz', true, 1),
  (2,  1, 'Vale das Pedrinhas/Nordeste de Amaralina', '30º BPM', 'Ten Freire', true, 2),
  (3,  1, 'Chapada', '30º BPM', 'Cap Felipe', true, 3),
  (4,  1, 'Santa Cruz', '30º BPM', 'Cap Danilo Xavier', true, 4),
  (5,  1, 'Bairro da Paz', '32º BPM', 'ST Moisés', true, 5),
  (6,  2, 'Rio Sena', '18ª CIPM', 'Cap Marco Vinicius', true, 6),
  (7,  2, 'Alto de Coutos', '19ª CIPM', 'Cap Porto', true, 7),
  (8,  2, 'Uruguai', '17ª CIPM', 'Cap Machado', true, 8),
  (9,  2, 'São Caetano', '9ª CIPM', 'Ten Augusto', true, 9),
  (10, 3, 'Narandiba', '23ª CIPM', 'Cap Marcio', true, 10),
  (11, 3, 'Águas Claras', '22º BPM', 'Cap Suzane', false, 11),
  (12, 4, 'PHOC II/Camaçari', '12º BPM', 'Cap Iane', true, 12),
  (13, 4, 'Itinga', '81ª CIPM', 'Cap Souza Júnior', true, 13),
  (14, 5, 'Rua Nova', '64ª CIPM', 'Cap Nonato', true, 14),
  (15, 5, 'George Américo', '65ª CIPM', 'Cap Fabian', true, 15),
  (16, 6, 'Monte Cristo', '15º BPM', 'Cap Saulo', true, 16),
  (17, 7, 'Nova Cidade', '77ª CIPM', 'Cap Oseias', true, 17),
  (18, 8, 'Santa Luzia', '83ª CIPM', 'Ten Braga', true, 18),
  (19, 9, 'Baianão', '8º BPM', 'Cap Álvaro', true, 19)
on conflict (id) do nothing;

-- Novembro/2026 (conferência de 22/12/2026).
-- Visitas P: Bairro da Paz, Uruguai, Narandiba, PHOC II/Camaçari, Rua Nova, Santa Luzia.
-- Projetos P: Bairro da Paz, São Caetano. Ações P: Alto de Coutos. Resto O.
-- Águas Claras (desativada) não entra.
insert into public.status_mensal (base_id, ano, mes, visitas, projetos, acoes) values
  (1,  2026, 11, 'O', 'O', 'O'),
  (2,  2026, 11, 'O', 'O', 'O'),
  (3,  2026, 11, 'O', 'O', 'O'),
  (4,  2026, 11, 'O', 'O', 'O'),
  (5,  2026, 11, 'P', 'P', 'O'),
  (6,  2026, 11, 'O', 'O', 'O'),
  (7,  2026, 11, 'O', 'O', 'P'),
  (8,  2026, 11, 'P', 'O', 'O'),
  (9,  2026, 11, 'O', 'P', 'O'),
  (10, 2026, 11, 'P', 'O', 'O'),
  (12, 2026, 11, 'P', 'O', 'O'),
  (13, 2026, 11, 'O', 'O', 'O'),
  (14, 2026, 11, 'P', 'O', 'O'),
  (15, 2026, 11, 'O', 'O', 'O'),
  (16, 2026, 11, 'O', 'O', 'O'),
  (17, 2026, 11, 'O', 'O', 'O'),
  (18, 2026, 11, 'P', 'O', 'O'),
  (19, 2026, 11, 'O', 'O', 'O')
on conflict (base_id, ano, mes) do nothing;

-- Conferência rápida (deve retornar 18 ativas, 10 completas, 8 com pendência):
-- select
--   count(*) as ativas,
--   count(*) filter (where visitas='O' and projetos='O' and acoes='O') as completas,
--   count(*) filter (where 'P' in (visitas, projetos, acoes)) as com_pendencia
-- from public.status_mensal where ano=2026 and mes=11;
