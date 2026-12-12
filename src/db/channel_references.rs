use crate::domain::{ChannelId, DisplayName, RepositoryError, ResolvedChannelReference};

pub(super) type ChannelReferenceRow = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<bool>,
    Option<String>,
);

pub(super) fn statement(pg: bool) -> String {
    let tokens = if pg {
        "select distinct value as token, split_part(value, '#', 1) as prefix,
        case when strpos(value,'#')>0 then split_part(value,'#',2) else value end as slug
        from jsonb_array_elements_text(?::jsonb)"
    } else {
        "select distinct value as token, case when instr(value,'#')>0 then substr(value,1,instr(value,'#')-1) else value end as prefix,
        substr(value,instr(value,'#')+1) as slug from json_each(?)"
    };
    let circle_name = normalized_name("c.name");
    let channel_name = normalized_name("target.name");
    crate::chatbot::sql(
        &format!(
            "with source as (
                select c.circle_id,m.user_id
                from channel_memberships m join channels c on c.id=m.channel_id
                where m.user_id=?uuid and c.id=?uuid
                  and (c.circle_id is null or exists(
                    select 1 from circle_memberships cm
                    where cm.circle_id=c.circle_id and cm.user_id=m.user_id
                  ))
             ), requested as (
                {tokens}
             ), scopes as (
                select r.token,r.slug,source.circle_id,source.user_id from source cross join requested r where r.token=r.slug
                union all
                select r.token,r.slug,c.id,source.user_id from source
                join circle_memberships cm on cm.user_id=source.user_id
                join circles c on c.id=cm.circle_id
                join requested r on r.token<>r.slug and (c.slug=r.prefix or {circle_name}=r.prefix)
             ), resolved_scopes as (
                select scopes.*, count(*) over (partition by token) as scope_count from scopes
             ), matched as (
                select s.token as slug,cast(target.id as text) as id,target.name,cast(target.circle_id as text) as circle_id,
                       tm.user_id is not null as is_member,
                       count(*) over (partition by s.token) as choices
                from resolved_scopes s
                join channels target on (target.circle_id=s.circle_id or (target.circle_id is null and s.circle_id is null))
                left join channel_memberships tm on tm.channel_id=target.id and tm.user_id=s.user_id
                where s.scope_count=1 and (target.kind in ('public','local') or (s.circle_id is not null and tm.user_id is not null))
                  and (target.slug=s.slug or {channel_name}=s.slug
                    or target.slug=replace(cast(s.circle_id as text),'-','') || '-' || s.slug)
             )
             select matched.id,matched.slug,matched.name,matched.is_member,matched.circle_id
             from source left join matched on matched.choices=1
             order by matched.slug"
        ),
        pg,
    )
}

pub(super) fn decode(
    rows: Vec<ChannelReferenceRow>,
) -> Result<Vec<ResolvedChannelReference>, RepositoryError> {
    if rows.is_empty() {
        return Err(RepositoryError::PermissionDenied);
    }
    rows.into_iter()
        .filter_map(|(id, slug, name, is_member, circle)| {
            Some((id?, slug?, name?, is_member?, circle))
        })
        .map(|(id, slug, name, is_member, circle)| {
            Ok(ResolvedChannelReference {
                id: ChannelId::new(id).map_err(super::storage)?,
                circle_id: circle
                    .map(|id| uuid::Uuid::parse_str(&id).map(crate::domain::CircleId::from_uuid))
                    .transpose()
                    .map_err(super::storage)?,
                slug,
                name: DisplayName::new(name).map_err(super::storage)?,
                is_member,
            })
        })
        .collect()
}

// SQLite lower() is ASCII-only. Keep the Norwegian alphabet consistent with PostgreSQL.
pub(super) fn normalized_name(column: &str) -> String {
    format!("lower(replace(replace(replace(replace({column},' ','-'),'Æ','æ'),'Ø','ø'),'Å','å'))")
}
