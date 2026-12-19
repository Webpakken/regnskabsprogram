-- Kræv CVR ved oprettelse af virksomhed og afvis pladsholder-navne som "Ingen".
-- Eksisterende virksomheder uden CVR påvirkes ikke (ingen NOT NULL på kolonnen).
-- Pladsholder-listen holdes i sync med companyNameHint i web/src/lib/cvr.ts.

-- Den gamle 2-arg version (fra 20260426100000) ligger stadig i databasen og kan kaldes
-- af authenticated uden CVR-krav. Fjern den, så der kun er én vej ind.
drop function if exists public.create_company_with_owner(text, text);

create or replace function public.create_company_with_owner(
  p_name text,
  p_cvr text default null,
  p_entity_type text default 'virksomhed'
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid;
  v_name text := nullif(trim(p_name), '');
  v_cvr text := nullif(regexp_replace(coalesce(p_cvr, ''), '\D', '', 'g'), '');
  v_entity_type text := lower(coalesce(nullif(trim(p_entity_type), ''), 'virksomhed'));
  v_email text;
begin
  if v_user_id is null then
    raise exception 'Ikke logget ind';
  end if;

  if v_cvr is null then
    raise exception 'CVR er påkrævet';
  end if;

  if v_cvr !~ '^\d{8}$' then
    raise exception 'CVR skal være præcis 8 cifre';
  end if;

  if v_name is null or length(v_name) < 2 then
    raise exception 'Virksomhedsnavn mangler';
  end if;

  if lower(v_name) in (
    'ingen', 'test', 'testing', 'asdf', 'xxx', 'navn', 'virksomhed', 'firma', 'n/a', 'na', 'none', '-'
  ) then
    raise exception 'Ugyldigt virksomhedsnavn';
  end if;

  if v_entity_type not in ('virksomhed', 'forening') then
    v_entity_type := 'virksomhed';
  end if;

  -- Standard faktura-e-mail = den e-mail brugeren oprettede sig med.
  select nullif(trim(email), '') into v_email from auth.users where id = v_user_id;

  insert into public.companies (name, cvr, entity_type, invoice_email)
  values (v_name, v_cvr, v_entity_type, v_email)
  returning id into v_company_id;

  insert into public.company_members (company_id, user_id, role)
  values (v_company_id, v_user_id, 'owner')
  on conflict (company_id, user_id) do update set role = 'owner';

  update public.profiles
  set current_company_id = v_company_id
  where id = v_user_id;

  -- Efter medlemskabet, så rollechecket i seed-funktionen går igennem.
  perform public.seed_default_chart_of_accounts(v_company_id);

  return v_company_id;
end;
$$;

grant execute on function public.create_company_with_owner(text, text, text) to authenticated;
