import { sql } from '../../runtime/database.mjs';

/**
 * lib/server/agent/release-deletion.ts for the import and storage tests, which
 * have no sign-in: a delete by an Owner with a live MFA session. `load` is the
 * test's sourceLoader and `imports` its stubs (context and publisher key), so
 * the delete shares the modules the test loads afterwards. Call it before any
 * other load: the loader keeps the first instance of a module, and the download
 * route loads this one too. The sign-in rules are
 * covered in tests/api/release-lifecycle.mjs and tests/api/plugins.mjs.
 * @returns {(kind: 'agent'|'plugin', id: string) => Promise<void>}
 */
export function releaseDeleter(load, imports) {
  const { deleteRelease } = load('lib/server/agent/release-deletion.ts', {
    ...imports,
    '../identity/mfa': { mfaSessionFence: async () => sql`TRUE`, requireLiveSessions: async () => {} },
    '../identity/policy/can': { can: async () => true, viewerCanSql: () => sql`TRUE` },
  });
  const owner = { id: 'owner', label: 'owner@example.test', permissions: ['*'] };
  return (kind, id) => deleteRelease(new Request('https://portal.test/api/releases', { method: 'POST' }), owner, kind, id);
}
