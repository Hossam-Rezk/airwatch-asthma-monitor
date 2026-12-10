-- AirWatch cloud schema. Run once in the Supabase SQL Editor of a new project.
-- Already applied to the project used by this repository (migration airwatch_profiles_and_alerts).

-- Patient profile: one row per auth user, created automatically on sign-up.
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text check (char_length(full_name) <= 120),
  date_of_birth date,
  phone text check (phone is null or phone ~ '^\+[1-9][0-9]{6,14}$'),
  city text check (char_length(city) <= 120),
  asthma_notes text check (char_length(asthma_notes) <= 2000),
  emergency_name text check (char_length(emergency_name) <= 120),
  emergency_email text check (emergency_email is null or emergency_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  emergency_whatsapp text check (emergency_whatsapp is null or emergency_whatsapp ~ '^\+[1-9][0-9]{6,14}$'),
  alerts_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Every emergency email that was sent (or attempted) for a user.
create table public.alerts (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  danger_since timestamptz not null,
  created_at timestamptz not null default now(),
  station_id text check (char_length(station_id) <= 64),
  readings jsonb,
  latitude double precision check (latitude between -90 and 90),
  longitude double precision check (longitude between -180 and 180),
  location_accuracy_m double precision,
  location_source text check (location_source in ('device', 'ip', 'none')),
  location_label text check (char_length(location_label) <= 200),
  email_to text,
  email_status text not null check (email_status in ('sent', 'failed', 'skipped')),
  error text
);
create index alerts_user_created_idx on public.alerts (user_id, created_at desc);

alter table public.profiles enable row level security;
alter table public.alerts enable row level security;

create policy "profiles: read own" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);
create policy "profiles: insert own" on public.profiles
  for insert to authenticated with check ((select auth.uid()) = id);
create policy "profiles: update own" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create policy "alerts: read own" on public.alerts
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "alerts: insert own" on public.alerts
  for insert to authenticated with check ((select auth.uid()) = user_id);

-- keep updated_at current
create function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();

-- create the profile row when someone signs up
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, nullif(new.raw_user_meta_data ->> 'full_name', ''));
  return new;
end;
$$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();
