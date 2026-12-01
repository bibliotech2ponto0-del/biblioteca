-- BiblioTech: solicitações e fluxo de aprovação administrativa.
-- Execute no SQL Editor do Supabase. Depois, cadastre o UUID do administrador principal
-- na tabela public.bibliotech_admin_principais (instruções ao final).

create table if not exists public.bibliotech_admin_principais (
  auth_user_id uuid primary key references auth.users(id) on delete cascade,
  cadastrado_em timestamptz not null default now()
);

create table if not exists public.bibliotech_solicitacoes_admin (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid not null references auth.users(id) on delete cascade,
  nome text not null,
  email text not null,
  status text not null default 'Pendente' check (status in ('Pendente','Aprovada','Recusada','TokenGerado')),
  solicitado_em timestamptz not null default now(),
  analisado_em timestamptz,
  analisado_por uuid references auth.users(id),
  unique(auth_user_id)
);

alter table public.bibliotech_admin_principais enable row level security;
alter table public.bibliotech_solicitacoes_admin enable row level security;
-- Sem políticas de SELECT/INSERT/UPDATE/DELETE para usuários finais: acesso via RPC SECURITY DEFINER.

create or replace function public.bibliotech_is_admin_principal()
returns boolean language sql stable security definer set search_path = public, pg_temp
as $$ select exists(select 1 from public.bibliotech_admin_principais where auth_user_id = auth.uid()) $$;

create or replace function public.solicitar_acesso_administrador()
returns text language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_user auth.users%rowtype; v_profile record; v_status text;
begin
  if auth.uid() is null then raise exception 'Faça login antes de solicitar acesso.'; end if;
  select * into v_user from auth.users where id = auth.uid();
  select nome, email, perfil, status into v_profile from public.usuarios where auth_user_id = auth.uid();
  if not found then raise exception 'Perfil Bibliotech não encontrado.'; end if;
  if v_profile.status <> 'Ativo' then raise exception 'Conta inativa.'; end if;
  if v_profile.perfil = 'Administrador' then return 'ja_autorizado'; end if;
  select status into v_status from public.bibliotech_solicitacoes_admin where auth_user_id = auth.uid();
  if v_status = 'Pendente' then return 'ja_pendente'; end if;
  insert into public.bibliotech_solicitacoes_admin(auth_user_id,nome,email,status,solicitado_em,analisado_em,analisado_por)
  values(auth.uid(),coalesce(nullif(v_profile.nome,''),v_user.raw_user_meta_data->>'full_name', 'Usuário'),coalesce(v_profile.email,v_user.email),'Pendente',now(),null,null)
  on conflict(auth_user_id) do update set nome=excluded.nome,email=excluded.email,status='Pendente',solicitado_em=now(),analisado_em=null,analisado_por=null;
  return 'solicitado';
end $$;

create or replace function public.listar_solicitacoes_administrador()
returns table(id uuid,nome text,email text,solicitado_em timestamptz,status text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$ begin
  if not public.bibliotech_is_admin_principal() then raise exception 'Apenas o administrador principal pode visualizar solicitações.'; end if;
  return query select r.id,r.nome,r.email,r.solicitado_em,r.status from public.bibliotech_solicitacoes_admin r order by r.solicitado_em desc;
end $$;

create or replace function public.aprovar_solicitacao_admin(p_solicitacao_id uuid)
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if not public.bibliotech_is_admin_principal() then raise exception 'Apenas o administrador principal pode aprovar solicitações.'; end if;
  update public.bibliotech_solicitacoes_admin set status='Aprovada',analisado_em=now(),analisado_por=auth.uid()
    where id=p_solicitacao_id and status='Pendente';
  if not found then raise exception 'Solicitação não encontrada ou não está pendente.'; end if;
  return true;
end $$;

create or replace function public.recusar_solicitacao_admin(p_solicitacao_id uuid)
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if not public.bibliotech_is_admin_principal() then raise exception 'Apenas o administrador principal pode recusar solicitações.'; end if;
  update public.bibliotech_solicitacoes_admin set status='Recusada',analisado_em=now(),analisado_por=auth.uid()
    where id=p_solicitacao_id and status='Pendente';
  if not found then raise exception 'Solicitação não encontrada ou não está pendente.'; end if;
  return true;
end $$;

create or replace function public.marcar_solicitacao_token_gerado(p_solicitacao_id uuid)
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if not public.bibliotech_is_admin_principal() then raise exception 'Apenas o administrador principal pode gerar tokens.'; end if;
  update public.bibliotech_solicitacoes_admin set status='TokenGerado',analisado_em=now(),analisado_por=auth.uid()
    where id=p_solicitacao_id and status='Aprovada';
  if not found then raise exception 'A solicitação precisa estar aprovada antes de gerar o token.'; end if;
  return true;
end $$;

revoke all on public.bibliotech_admin_principais from anon, authenticated;
revoke all on public.bibliotech_solicitacoes_admin from anon, authenticated;
revoke all on function public.bibliotech_is_admin_principal() from public;
revoke all on function public.solicitar_acesso_administrador() from public;
revoke all on function public.listar_solicitacoes_administrador() from public;
revoke all on function public.aprovar_solicitacao_admin(uuid) from public;
revoke all on function public.recusar_solicitacao_admin(uuid) from public;
revoke all on function public.marcar_solicitacao_token_gerado(uuid) from public;
grant execute on function public.bibliotech_is_admin_principal() to authenticated;
grant execute on function public.solicitar_acesso_administrador() to authenticated;
grant execute on function public.listar_solicitacoes_administrador() to authenticated;
grant execute on function public.aprovar_solicitacao_admin(uuid) to authenticated;
grant execute on function public.recusar_solicitacao_admin(uuid) to authenticated;
grant execute on function public.marcar_solicitacao_token_gerado(uuid) to authenticated;

-- IMPORTANTE: cadastre o UUID real da conta que será o administrador principal.
-- Substitua o UUID abaixo pelo ID em Authentication > Users.
-- insert into public.bibliotech_admin_principais(auth_user_id) values ('SEU-UUID-AQUI');


-- ================================================================
-- TOKENS ADMINISTRATIVOS: geração, listagem, revogação e uso único
-- Execute este bloco depois da migração de solicitações acima.
-- O token é vinculado à solicitação aprovada e ao usuário solicitante.
-- ================================================================
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.bibliotech_tokens_admin (
  id bigint generated always as identity primary key,
  solicitacao_id uuid not null references public.bibliotech_solicitacoes_admin(id) on delete cascade,
  auth_user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique,
  criado_por uuid not null references auth.users(id),
  criado_em timestamptz not null default now(),
  expira_em timestamptz not null,
  utilizado_em timestamptz,
  revogado_em timestamptz
);

alter table public.bibliotech_tokens_admin enable row level security;
revoke all on public.bibliotech_tokens_admin from anon, authenticated;

create or replace function public.gerar_token_administrador(
  p_validade_horas integer,
  p_solicitacao_id uuid
) returns text
language plpgsql security definer set search_path = public, extensions, pg_temp
as $$
declare
  v_request public.bibliotech_solicitacoes_admin%rowtype;
  v_token text;
begin
  if not public.bibliotech_is_admin_principal() then
    raise exception 'Apenas o administrador principal pode gerar tokens.';
  end if;
  if p_validade_horas not between 1 and 168 then
    raise exception 'A validade deve ser de 1 a 168 horas.';
  end if;
  select * into v_request from public.bibliotech_solicitacoes_admin
   where id = p_solicitacao_id and status = 'Aprovada' for update;
  if not found then raise exception 'A solicitação precisa estar aprovada.'; end if;
  if exists (select 1 from public.bibliotech_tokens_admin
      where solicitacao_id = p_solicitacao_id and utilizado_em is null
      and revogado_em is null and expira_em > now()) then
    raise exception 'Já existe um token ativo para esta solicitação.';
  end if;
  v_token := upper(encode(extensions.gen_random_bytes(16), 'hex'));
  insert into public.bibliotech_tokens_admin
    (solicitacao_id, auth_user_id, token_hash, criado_por, expira_em)
  values (p_solicitacao_id, v_request.auth_user_id,
    encode(extensions.digest(v_token, 'sha256'), 'hex'), auth.uid(),
    now() + make_interval(hours => p_validade_horas));
  return v_token;
end $$;

create or replace function public.validar_token_administrador(p_token text)
returns boolean language plpgsql security definer
set search_path = public, extensions, pg_temp
as $$
declare v_token public.bibliotech_tokens_admin%rowtype;
begin
  if auth.uid() is null then raise exception 'Faça login antes de validar o token.'; end if;
  if p_token !~ '^[A-F0-9]{32}$' then return false; end if;
  select * into v_token from public.bibliotech_tokens_admin
   where token_hash = encode(extensions.digest(upper(p_token), 'sha256'), 'hex')
     and auth_user_id = auth.uid() and utilizado_em is null
     and revogado_em is null and expira_em > now()
   for update;
  if not found then return false; end if;
  update public.usuarios set perfil = 'Administrador'
   where auth_user_id = auth.uid() and status = 'Ativo';
  if not found then raise exception 'Perfil ativo não encontrado para esta conta.'; end if;
  update public.bibliotech_tokens_admin set utilizado_em = now() where id = v_token.id;
  update public.bibliotech_solicitacoes_admin set status = 'TokenGerado', analisado_em = now(), analisado_por = auth.uid()
   where id = v_token.solicitacao_id;
  return true;
end $$;

create or replace function public.listar_tokens_administrador()
returns table(id bigint, criador_nome text, criado_em timestamptz, expira_em timestamptz,
  utilizado_em timestamptz, revogado_em timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp
as $$ begin
  if not public.bibliotech_is_admin_principal() then
    raise exception 'Apenas o administrador principal pode listar tokens.';
  end if;
  return query select t.id, coalesce(u.nome, 'Administrador'), t.criado_em,
    t.expira_em, t.utilizado_em, t.revogado_em
  from public.bibliotech_tokens_admin t
  left join public.usuarios u on u.auth_user_id = t.criado_por
  order by t.criado_em desc;
end $$;

create or replace function public.revogar_token_administrador(p_id bigint)
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if not public.bibliotech_is_admin_principal() then
    raise exception 'Apenas o administrador principal pode revogar tokens.';
  end if;
  update public.bibliotech_tokens_admin set revogado_em = now()
   where id = p_id and utilizado_em is null and revogado_em is null;
  if not found then raise exception 'Token não encontrado ou já utilizado/revogado.'; end if;
  return true;
end $$;

revoke all on function public.gerar_token_administrador(integer,uuid) from public;
revoke all on function public.validar_token_administrador(text) from public;
revoke all on function public.listar_tokens_administrador() from public;
revoke all on function public.revogar_token_administrador(bigint) from public;
grant execute on function public.gerar_token_administrador(integer,uuid) to authenticated;
grant execute on function public.validar_token_administrador(text) to authenticated;
grant execute on function public.listar_tokens_administrador() to authenticated;
grant execute on function public.revogar_token_administrador(bigint) to authenticated;
