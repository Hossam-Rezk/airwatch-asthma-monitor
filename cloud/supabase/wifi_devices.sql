-- AirWatch Wi-Fi devices (Pico W / Pico 2 W). Run after schema.sql.
-- Already applied to the project used by this repository (migration airwatch_wifi_devices).
--
-- How it works: the Pico W posts each reading to the device_ingest() function with its own
-- secret device key. The website (signed in as the owner) reads the readings, runs the AI and
-- writes the risk level back to the device row; device_ingest() returns that risk to the Pico.
-- Only a SHA-256 hash of the device key is stored.

create extension if not exists pgcrypto with schema extensions;

create table public.devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  station_id text check (char_length(station_id) <= 64),
  last_seen timestamptz,
  risk text check (risk in ('SAFE', 'WARNING', 'DANGER')),
  risk_at timestamptz,
  created_at timestamptz not null default now()
);
create index devices_user_id_idx on public.devices (user_id);

create table public.device_readings (
  id bigint generated always as identity primary key,
  device_id uuid not null references public.devices (id) on delete cascade,
  created_at timestamptz not null default now(),
  reading jsonb not null
);
create index device_readings_device_id_idx on public.device_readings (device_id, id);

alter table public.devices enable row level security;
alter table public.device_readings enable row level security;

create policy "owner reads devices" on public.devices
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "owner adds devices" on public.devices
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "owner updates devices" on public.devices
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "owner removes devices" on public.devices
  for delete to authenticated using ((select auth.uid()) = user_id);
create policy "owner reads device readings" on public.device_readings
  for select to authenticated using (
    exists (select 1 from public.devices d where d.id = device_id and d.user_id = (select auth.uid())));

-- at most 5 devices per account (a trigger: a policy reading its own table would recurse)
create or replace function public.devices_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select count(*) from public.devices where user_id = new.user_id) >= 5 then
    raise exception 'device limit reached' using errcode = 'P0001', hint = 'max 5 devices per account';
  end if;
  return new;
end;
$$;
revoke all on function public.devices_limit() from public, anon, authenticated;
create trigger devices_limit before insert on public.devices
  for each row execute function public.devices_limit();

-- the owner may rename a device and set its risk level, nothing else
revoke insert, update on public.devices from anon, authenticated;
grant insert (name, key_hash) on public.devices to authenticated;
grant update (name, risk, risk_at) on public.devices to authenticated;
revoke insert, update, delete on public.device_readings from anon, authenticated;

-- Called by the Pico W with the publishable key: POST /rest/v1/rpc/device_ingest
create or replace function public.device_ingest(p_key text, p_reading jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.devices%rowtype;
  new_id bigint;
begin
  if p_key is null or char_length(p_key) < 20 or char_length(p_key) > 100 then
    return jsonb_build_object('ok', false, 'error', 'bad device key');
  end if;
  select * into d from public.devices
   where key_hash = encode(extensions.digest(p_key, 'sha256'), 'hex');
  if not found then
    return jsonb_build_object('ok', false, 'error', 'unknown device key');
  end if;
  if jsonb_typeof(p_reading) is distinct from 'object' or octet_length(p_reading::text) > 2000 then
    return jsonb_build_object('ok', false, 'error', 'bad reading');
  end if;

  -- at most one stored reading per second per device
  if d.last_seen is null or d.last_seen < now() - interval '1 second' then
    insert into public.device_readings (device_id, reading) values (d.id, p_reading) returning id into new_id;
    update public.devices
       set last_seen = now(), station_id = left(p_reading ->> 'station_id', 64)
     where id = d.id;
    if new_id % 200 = 0 then        -- keep one day of history
      delete from public.device_readings where device_id = d.id and created_at < now() - interval '1 day';
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'risk', d.risk,
    'risk_age_s', case when d.risk_at is null then null else floor(extract(epoch from now() - d.risk_at)) end);
end;
$$;

revoke all on function public.device_ingest(text, jsonb) from public;
-- anon only: the Pico has no user account, the device key is its credential
grant execute on function public.device_ingest(text, jsonb) to anon;

-- Called by the website (signed in) after the AI has scored a reading; uses the server clock,
-- so device_ingest can tell the Pico how fresh the risk level is.
create or replace function public.device_set_risk(p_device uuid, p_risk text)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.devices set risk = p_risk, risk_at = now()
   where id = p_device and user_id = (select auth.uid());
$$;
revoke all on function public.device_set_risk(uuid, text) from public, anon;
grant execute on function public.device_set_risk(uuid, text) to authenticated;
