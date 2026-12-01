-- The minimum portal version (docs/self-hosting.md, "Agent releases from GitHub"): portal 0.1.0 refuses a signed agent
-- manifest with minPortalVersion as manifestInvalid, and the daily check skips that release until its files change. This
-- portal reads the field. Without its fingerprint, the next check tries such a release again; an invalid one fails again
-- and gets its fingerprint back. It requests no check.
UPDATE agent_release_imports SET fingerprint=NULL WHERE kind='agent' AND source='github' AND status='failed' AND reason='manifestInvalid';
