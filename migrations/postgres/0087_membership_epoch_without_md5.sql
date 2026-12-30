-- PostgreSQL without MD5 support refuses md5() at run time. The defaults from
-- 0071 are evaluated on every insert, also when the membership already exists,
-- so signing in stopped. gen_random_uuid() is built in and needs no MD5.
-- Setting the same default again is harmless where it was already repaired.
set local lock_timeout = '2s';

alter table channel_memberships alter column app_membership_epoch set default gen_random_uuid()::text;
alter table circle_memberships alter column app_membership_epoch set default gen_random_uuid()::text;

create or replace function app_response_changed() returns trigger language plpgsql as $$
begin
 -- Updating the binding row serializes its sequence and commit order across replicas.
 update app_bindings set revision=revision+1 where id=new.binding_id;
 insert into app_binding_events(binding_id,sequence,event_id,kind,subject_id,revision)
 select b.id,b.revision,gen_random_uuid()::text,case when new.sharing=0 then 'response.revoked' else new.event_kind end,s.subject_id,new.revision from app_bindings b join app_subjects s on s.app_id=b.app_id and s.user_id=new.user_id where b.id=new.binding_id;
 return new;
end $$;
