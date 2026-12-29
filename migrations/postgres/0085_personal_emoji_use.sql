-- How often and how recently an account uses each emoji. The reaction row reads it;
-- clearing it never touches chat history.
create table personal_emoji_use (
  user_id uuid not null references users(id) on delete cascade,
  emoji text not null check (octet_length(emoji) between 1 and 32),
  points bigint not null check (points > 0),
  used_at timestamptz not null,
  primary key (user_id, emoji)
);
