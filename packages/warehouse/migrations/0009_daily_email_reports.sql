-- Daily email reports. The agency copy goes out for every active client;
-- the client's own addresses only receive it once report_enabled is turned
-- on for that client, so nothing reaches a client by default.
alter table dim_client add column report_enabled boolean not null default false;
alter table dim_client add column report_recipients text[] not null default '{}';

-- One row per (client, report day, recipient). The primary key is what makes
-- a re-triggered cron run unable to email the same report twice.
create table report_sends (
  client_id uuid not null references dim_client (client_id) on delete cascade,
  report_date date not null,
  recipient text not null,
  status text not null check (status in ('sending', 'sent', 'failed', 'held')),
  error text,
  sent_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (client_id, report_date, recipient)
);

-- No policy on purpose: recipient addresses are server-only data.
alter table report_sends enable row level security;
