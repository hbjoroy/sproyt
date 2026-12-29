-- Emojis a circle has made for itself. Messages and reactions carry `:name:`;
-- the drawing is always the one the server rebuilt from permitted shapes.
create table circle_emojis (
  id uuid primary key,
  circle_id uuid not null references circles(id) on delete cascade,
  name text not null check (octet_length(name) between 2 and 30),
  words text not null default '' check (octet_length(words) <= 320),
  svg text not null check (octet_length(svg) between 1 and 16384),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null,
  unique (circle_id, name)
);
create index circle_emojis_created_by on circle_emojis(created_by);
