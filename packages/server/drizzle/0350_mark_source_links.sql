-- Custom data migration, scaffolded through drizzle-kit generate --custom.
-- Until now nobody could add links to an imported event, so all it has are its source's.
update event_links l set from_source=true
from source_revisions r
where r.workspace_id=l.workspace_id and r.event_id=l.event_id;
