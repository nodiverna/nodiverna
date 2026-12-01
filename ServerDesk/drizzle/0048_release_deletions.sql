-- Deleted releases (docs/self-hosting.md, "Delete a release"): a delete now removes the release and its files and keeps
-- one record per tag in release_deletions. This turns every old tombstone (agent_release_states.state='deleted') into
-- such a record and removes its file, import, release and state rows. No record when another release that is not
-- deleted has the same version; with two tombstones for one version the newer one counts. Afterwards a state is always
-- 'disabled'. The object storage is not touched: the next check removes chunks that no file row uses.
CREATE TABLE "release_deletions" (
	"tag" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"version" text NOT NULL,
	"deleted_at" bigint NOT NULL,
	"deleted_by" text NOT NULL,
	"reimport_requested_at" bigint,
	CONSTRAINT "release_deletions_kind_check" CHECK (kind IN ('agent','plugin'))
);
--> statement-breakpoint
INSERT INTO release_deletions (tag,kind,version,deleted_at,deleted_by)
SELECT DISTINCT ON (r.version) 'agent-v'||r.version,'agent',r.version,s.updated_at,s.updated_by
 FROM agent_release_states s JOIN agent_releases r ON r.id=s.release_id
 WHERE s.state='deleted' AND NOT EXISTS (SELECT 1 FROM agent_releases o WHERE o.version=r.version
  AND NOT EXISTS (SELECT 1 FROM agent_release_states d WHERE d.release_id=o.id AND d.state='deleted'))
 ORDER BY r.version,s.updated_at DESC,s.release_id;--> statement-breakpoint
DELETE FROM agent_release_files f WHERE EXISTS (SELECT 1 FROM agent_release_states s WHERE s.release_id=f.release_id AND s.state='deleted');--> statement-breakpoint
-- The import row of the tombstone and, when no other release has its version, of its tag.
DELETE FROM agent_release_imports i WHERE i.kind='agent' AND (EXISTS (SELECT 1 FROM agent_release_states s WHERE s.release_id=i.release_id AND s.state='deleted')
 OR EXISTS (SELECT 1 FROM release_deletions d WHERE d.tag=i.tag));--> statement-breakpoint
DELETE FROM agent_releases r WHERE EXISTS (SELECT 1 FROM agent_release_states s WHERE s.release_id=r.id AND s.state='deleted');--> statement-breakpoint
DELETE FROM agent_release_states WHERE state='deleted';--> statement-breakpoint
ALTER TABLE "agent_release_states" DROP CONSTRAINT "agent_release_states_state_check";--> statement-breakpoint
ALTER TABLE "agent_release_states" ADD CONSTRAINT "agent_release_states_state_check" CHECK (state = 'disabled');
