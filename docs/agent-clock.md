# Agent reply clock

The optional installation setting `SPROYT_CHAT_AGENT_DEFAULT_TIMEZONE` accepts a
supported IANA timezone such as `Europe/Oslo`. Empty or space-only is unset;
unsupported values and control characters fail startup. This clock setting
does not identify the human's or agent's physical location.

Replies use a valid weather timezone first, then a valid ferry timezone, then
the configured installation default, then UTC. Unset preserves the previous
fallback behavior. The model receives the server's current clock, local date
and weekday with basis `source_context`, `configured_default` or `utc_only`.
It is instructed to name the timezone, including UTC; this is not a
deterministic guarantee of model-generated wording. Location sharing retains
its existing consent boundaries.

Helm exposes `config.chatAgentDefaultTimezone`, default empty. The environment
key is omitted when unset, preserving existing renders. A Canary-only value
does not change production workers claiming the same shared queue; keep #449
open pending broader worker and manual acceptance.

This setting needs no database migration, live agent configuration update or
new backup. Retain the existing separate migration image: the live ledger
deliberately excludes migration 71, which remains withheld. The separately
parked per-agent persistence/UI candidate must not be deployed by substituting
an ordinary app image as the migration image.
