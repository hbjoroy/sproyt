-- Optional agent clock display zone; no inferred location or existing-setting backfill.
alter table circle_chat_agents add column clock_timezone text;
