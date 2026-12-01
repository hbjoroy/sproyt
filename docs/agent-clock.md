# Agent clock timezone

`clock_timezone` is an optional IANA timezone for an agent's reply clock. It is
independent of weather/ferry availability and does not identify the human's or
agent's physical location. Managers edit it with the existing agent behaviour
settings and revision check. Missing PATCH fields preserve the setting; `null`
clears it. No existing agent is assigned a timezone by the migration.

The server uses the explicit zone first. Without one, the existing weather then
ferry timezone remains the compatibility fallback, followed by UTC. The model
receives the actual server clock, date and weekday and a basis of
`configured_agent`, `source_context` or `utc_only`. UTC clock answers are
instructed to name UTC; this instruction is not a deterministic guarantee of
model-generated wording. Location sharing still needs its existing consent.

Older servers omit the field. The editor distinguishes this unknown state from
automatic mode, preserves an unconfirmed clock draft and reconciles any other
saved fields and revision. An actual created agent is retained even if its old
server did not confirm the clock setting, so retry updates that identity.

Schema 85 adds only a nullable column. Old normal runtimes can retain it when
updating their known columns, but old workers do not use it. Shared production
and Canary workers still claim the same queue; this setting alone does not
complete #449 or establish live acceptance. Do not change live agent settings
as part of a Canary release against the shared database.

Release requires a migration image containing schema 85 and the ordinary
pre-migration backup gate. The old migration image must not run against the
forward ledger. A runtime rollback must retain the new migration image and
compatible chart while rolling back only the web image to its verified digest.
Reverting the whole GitOps release commit or invoking the old migrator is not
an approved rollback procedure. Record the actual rendered pins and image
provenance before any GitOps merge.
