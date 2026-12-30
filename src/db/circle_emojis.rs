//! Circle emojis, written once for both databases like the account export.

use chrono::{DateTime, Utc};
use uuid::Uuid;

use super::{sql_error, storage};
use crate::domain::{CircleEmoji, CircleId, RepositoryError, UserId};

pub(crate) const SELECT: &str = "select cast(e.id as text) as id,cast(e.circle_id as text) as circle_id,e.name,e.words,e.svg,e.shared,cast(e.created_by as text) as created_by,u.display_name as created_by_name,e.created_at from circle_emojis e left join users u on u.id=e.created_by";

pub(crate) fn from_row<R>(row: R) -> Result<CircleEmoji, RepositoryError>
where
    R: sqlx::Row,
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> String: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> Option<String>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> bool: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> DateTime<Utc>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    let uuid = |column: &str| -> Result<Uuid, RepositoryError> {
        Uuid::parse_str(&row.try_get::<String, _>(column).map_err(sql_error)?).map_err(storage)
    };
    Ok(CircleEmoji {
        id: uuid("id")?,
        circle_id: CircleId::from_uuid(uuid("circle_id")?),
        name: row.try_get("name").map_err(sql_error)?,
        words: row.try_get("words").map_err(sql_error)?,
        svg: row.try_get("svg").map_err(sql_error)?,
        shared: row.try_get("shared").map_err(sql_error)?,
        created_by: row
            .try_get::<Option<String>, _>("created_by")
            .map_err(sql_error)?
            .map(UserId::new)
            .transpose()
            .map_err(storage)?,
        created_by_name: row.try_get("created_by_name").map_err(sql_error)?,
        created_at: row.try_get("created_at").map_err(sql_error)?,
    })
}

macro_rules! circle_role {
    ($db:expr, $pg:expr, $actor:expr, $circle:expr) => {
        sqlx::query_as::<_, (String, String)>(&crate::chatbot::sql(
            "select m.role,u.display_name from circle_memberships m join users u on u.id=m.user_id where m.circle_id=?uuid and m.user_id=?uuid and u.kind='human'",
            $pg,
        ))
        .bind($circle.to_string())
        .bind($actor.to_string())
        .fetch_optional($db)
        .await
        .map_err(crate::db::sql_error)?
        .and_then(|(role, name)| Some((crate::domain::CircleRole::parse(&role)?, name)))
    };
}
pub(crate) use circle_role;

// One writer at a time per circle keeps the count and the name check exact.
// SQLite takes its write lock here, before any read. Between circles a unique
// index settles a shared name, and the shared count may pass its limit by the
// few that are shared in the same instant.
macro_rules! lock_circle {
    ($tx:ident, $pg:expr, $circle:expr) => {
        sqlx::query(&crate::chatbot::sql(
            if $pg {
                "select id from circles where id=?uuid for update"
            } else {
                "update circles set id=id where id=?uuid"
            },
            $pg,
        ))
        .bind($circle.to_string())
        .execute(&mut *$tx)
        .await
        .map_err(crate::db::sql_error)?
    };
}
pub(crate) use lock_circle;

macro_rules! audit_circle_emoji {
    ($tx:ident, $pg:expr, $actor:expr, $circle:expr, $action:expr, $name:expr) => {
        sqlx::query(&crate::chatbot::sql(
            &format!(
                "insert into audit_events(actor_id,action,target_kind,target_id,payload) values (?uuid,?,'circle',?,{})",
                if $pg { "cast(? as jsonb)" } else { "?" }
            ),
            $pg,
        ))
        .bind($actor.to_string())
        .bind($action)
        .bind($circle.to_string())
        .bind(serde_json::json!({ "name": $name }).to_string())
        .execute(&mut *$tx)
        .await
        .map_err(crate::db::sql_error)?
    };
}
pub(crate) use audit_circle_emoji;

macro_rules! circle_emoji_repository {
    ($pg:expr) => {
        fn circle_emojis(
            &self,
            actor: UserId,
            circle_id: Option<crate::domain::CircleId>,
        ) -> RepositoryFuture<'_, Vec<crate::domain::CircleEmoji>> {
            Box::pin(async move {
                use crate::db::circle_emojis::{SELECT, circle_role, from_row};
                let query = crate::chatbot::sql(
                    &match &circle_id {
                        Some(_) => format!("{SELECT} where e.circle_id=?uuid or (e.shared and not exists (select 1 from circle_emojis own where own.circle_id=?uuid and own.name=e.name))"),
                        None => format!("{SELECT} where e.shared"),
                    },
                    $pg,
                );
                let mut found = sqlx::query(&query);
                if let Some(circle_id) = &circle_id {
                    if circle_role!(&self.pool, $pg, actor, circle_id).is_none() {
                        return Err(RepositoryError::PermissionDenied);
                    }
                    found = found.bind(circle_id.to_string()).bind(circle_id.to_string());
                }
                let mut items = found
                    .fetch_all(&self.pool)
                    .await
                    .map_err(sql_error)?
                    .into_iter()
                    .map(from_row)
                    .collect::<Result<Vec<_>, _>>()?;
                // The two databases collate differently.
                items.sort_by(|left, right| left.name.cmp(&right.name));
                Ok(items)
            })
        }

        fn create_circle_emoji(
            &self,
            command: crate::domain::CreateCircleEmoji,
        ) -> RepositoryFuture<'_, crate::domain::CircleEmoji> {
            Box::pin(async move {
                use crate::db::circle_emojis::{audit_circle_emoji, circle_role, lock_circle};
                let mut tx = self.pool.begin().await.map_err(sql_error)?;
                lock_circle!(tx, $pg, command.circle_id);
                let member = circle_role!(&mut *tx, $pg, command.actor, command.circle_id);
                let Some((_, author)) = member
                    .filter(|(role, _)| Policy::can_create_circle_emoji(Some(role)))
                else {
                    return Err(RepositoryError::PermissionDenied);
                };
                let (count, taken, lent): (i64, i64, i64) = sqlx::query_as(&crate::chatbot::sql(
                    "select coalesce(sum(case when circle_id=?uuid then 1 else 0 end),0),coalesce(sum(case when name=? then 1 else 0 end),0),coalesce(sum(case when shared then 1 else 0 end),0) from circle_emojis where circle_id=?uuid or shared",
                    $pg,
                ))
                .bind(command.circle_id.to_string())
                .bind(&command.name)
                .bind(command.circle_id.to_string())
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                if taken > 0 {
                    return Err(RepositoryError::Conflict);
                }
                if count >= crate::domain::CIRCLE_EMOJI_MAX as i64
                    || (command.shared && lent >= crate::domain::SHARED_EMOJI_MAX as i64)
                {
                    return Err(RepositoryError::Quota);
                }
                // PostgreSQL keeps microseconds; every backend returns the same instant.
                let created_at = chrono::SubsecRound::trunc_subsecs(Utc::now(), 3);
                let id = uuid::Uuid::now_v7();
                sqlx::query(&crate::chatbot::sql(
                    "insert into circle_emojis(id,circle_id,name,words,svg,shared,created_by,created_at) values(?uuid,?uuid,?,?,?,?,?uuid,?)",
                    $pg,
                ))
                .bind(id.to_string())
                .bind(command.circle_id.to_string())
                .bind(&command.name)
                .bind(&command.words)
                .bind(&command.svg)
                .bind(command.shared)
                .bind(command.actor.to_string())
                .bind(created_at)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
                audit_circle_emoji!(
                    tx, $pg, command.actor, command.circle_id, "circle.emoji_created", command.name
                );
                if command.shared {
                    audit_circle_emoji!(
                        tx, $pg, command.actor, command.circle_id, "circle.emoji_shared", command.name
                    );
                }
                tx.commit().await.map_err(sql_error)?;
                Ok(crate::domain::CircleEmoji {
                    id,
                    circle_id: command.circle_id,
                    name: command.name,
                    words: command.words,
                    svg: command.svg,
                    shared: command.shared,
                    created_by: Some(command.actor),
                    created_by_name: Some(author),
                    created_at,
                })
            })
        }

        fn share_circle_emoji(
            &self,
            actor: UserId,
            circle_id: crate::domain::CircleId,
            emoji_id: uuid::Uuid,
            shared: bool,
        ) -> RepositoryFuture<'_, crate::domain::CircleEmoji> {
            Box::pin(async move {
                use crate::db::circle_emojis::{SELECT, audit_circle_emoji, circle_role, from_row, lock_circle};
                let mut tx = self.pool.begin().await.map_err(sql_error)?;
                lock_circle!(tx, $pg, circle_id);
                let Some((role, _)) = circle_role!(&mut *tx, $pg, actor, circle_id) else {
                    return Err(RepositoryError::PermissionDenied);
                };
                let query = crate::chatbot::sql(
                    &format!("{SELECT} where e.id=?uuid and e.circle_id=?uuid"),
                    $pg,
                );
                let mut item = sqlx::query(&query)
                    .bind(emoji_id.to_string())
                    .bind(circle_id.to_string())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(sql_error)?
                    .map(from_row)
                    .ok_or(RepositoryError::NotFound)??;
                if !Policy::can_manage_circle_emoji(Some(&role), item.created_by.as_ref() == Some(&actor)) {
                    return Err(RepositoryError::PermissionDenied);
                }
                if item.shared == shared {
                    return Ok(item);
                }
                if shared {
                    let (lent, taken): (i64, i64) = sqlx::query_as(&crate::chatbot::sql(
                        "select count(*),coalesce(sum(case when name=? then 1 else 0 end),0) from circle_emojis where shared",
                        $pg,
                    ))
                    .bind(&item.name)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                    if taken > 0 {
                        return Err(RepositoryError::Conflict);
                    }
                    if lent >= crate::domain::SHARED_EMOJI_MAX as i64 {
                        return Err(RepositoryError::Quota);
                    }
                }
                sqlx::query(&crate::chatbot::sql(
                    "update circle_emojis set shared=? where id=?uuid",
                    $pg,
                ))
                .bind(shared)
                .bind(emoji_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
                let action = if shared { "circle.emoji_shared" } else { "circle.emoji_unshared" };
                audit_circle_emoji!(tx, $pg, actor, circle_id, action, item.name);
                tx.commit().await.map_err(sql_error)?;
                item.shared = shared;
                Ok(item)
            })
        }

        fn remove_circle_emoji(
            &self,
            actor: UserId,
            circle_id: crate::domain::CircleId,
            emoji_id: uuid::Uuid,
        ) -> RepositoryFuture<'_, ()> {
            Box::pin(async move {
                use crate::db::circle_emojis::{audit_circle_emoji, circle_role, lock_circle};
                let mut tx = self.pool.begin().await.map_err(sql_error)?;
                lock_circle!(tx, $pg, circle_id);
                let Some((role, _)) = circle_role!(&mut *tx, $pg, actor, circle_id) else {
                    return Err(RepositoryError::PermissionDenied);
                };
                let (name, created_by): (String, Option<String>) =
                    sqlx::query_as(&crate::chatbot::sql(
                        "select name,cast(created_by as text) from circle_emojis where id=?uuid and circle_id=?uuid",
                        $pg,
                    ))
                    .bind(emoji_id.to_string())
                    .bind(circle_id.to_string())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(sql_error)?
                    .ok_or(RepositoryError::NotFound)?;
                let own = created_by == Some(actor.to_string());
                if !Policy::can_manage_circle_emoji(Some(&role), own) {
                    return Err(RepositoryError::PermissionDenied);
                }
                sqlx::query(&crate::chatbot::sql(
                    "delete from circle_emojis where id=?uuid",
                    $pg,
                ))
                .bind(emoji_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
                audit_circle_emoji!(tx, $pg, actor, circle_id, "circle.emoji_removed", name);
                tx.commit().await.map_err(sql_error)
            })
        }
    };
}
pub(crate) use circle_emoji_repository;

/// A reaction can only use an emoji from the channel's own circle, or a shared one.
macro_rules! require_circle_emoji {
    ($tx:ident, $pg:expr, $channel:expr, $emoji:expr) => {
        if let Some(name) = crate::domain::circle_emoji_name($emoji) {
            let known: Option<i64> = sqlx::query_scalar(&crate::chatbot::sql(
                "select cast(1 as bigint) from circle_emojis e join channels c on c.id=?uuid where e.name=? and (e.shared or e.circle_id=c.circle_id) limit 1",
                $pg,
            ))
            .bind($channel.to_string())
            .bind(name)
            .fetch_optional(&mut *$tx)
            .await
            .map_err(crate::db::sql_error)?;
            if known.is_none() {
                return Err(RepositoryError::NotFound);
            }
        }
    };
}
pub(crate) use require_circle_emoji;
