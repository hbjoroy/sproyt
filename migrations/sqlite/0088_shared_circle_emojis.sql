-- A circle can lend an emoji to every other circle, to Felles and to direct
-- messages. A shared name is unique among the shared ones. A circle's own emoji
-- still wins there, so what is already written never changes its picture.
alter table circle_emojis add column shared boolean not null default false check (shared in (0,1));
create unique index circle_emojis_shared_name on circle_emojis(name) where shared;
