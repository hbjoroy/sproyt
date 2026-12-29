-- Emojis a circle has made for itself. Messages and reactions carry `:name:`;
-- the drawing is always the one the server rebuilt from permitted shapes.
create table circle_emojis (
  id text primary key,
  circle_id text not null references circles(id) on delete cascade,
  name text not null check (length(cast(name as blob)) between 2 and 30),
  words text not null default '' check (length(cast(words as blob)) <= 320),
  svg text not null check (length(cast(svg as blob)) between 1 and 16384),
  created_by text references users(id) on delete set null,
  created_at text not null,
  unique (circle_id, name)
);
create index circle_emojis_created_by on circle_emojis(created_by);
