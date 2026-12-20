// The closed-gate acceptance on a restored copy (docs/SPEC.md, "Restore and
// cutover", step 4; review round 4, Fix 4): over the direct connection, with
// each restored owner's ID set as the request's auth.uid(),
// eden_private.is_member is false for both workspaces, and my_workspaces
// lists nothing. Each probe runs in its own transaction as `authenticated`
// and is rolled back. Reports counts only, never an ID.

export const OWNER_GATE_CHECK = 'the closed gate holds for every restored owner';

export async function checkOwnersShutOut(db) {
  const { rows: workspaces } = await db.query('select id from eden.workspaces order by kind');
  const { rows: owners } = await db.query(
    `select distinct user_id from eden.workspace_members where role = 'owner' order by user_id`);
  const problems = [];
  if (workspaces.length !== 2) problems.push(`${workspaces.length} workspaces restored, not 2`);
  if (!owners.length) problems.push('no restored owner to check');

  let admitted = 0;
  let listed = 0;
  const as = async (userId, fn) => {
    await db.query('begin');
    try {
      // The verify session reads with row_security off; a request has it on.
      await db.query('set local row_security = on');
      await db.query('set local role authenticated');
      await db.query(`select pg_catalog.set_config('request.jwt.claims', $1, true)`,
        [JSON.stringify({ sub: userId, role: 'authenticated' })]);
      return await fn();
    } finally {
      await db.query('rollback');
    }
  };
  for (const { user_id: userId } of owners) {
    for (const { id } of workspaces) {
      const yes = await as(userId, async () => {
        const { rows } = await db.query(
          'select eden_private.is_member($1, false) as member, eden_private.is_member($1, true) as owner', [id]);
        return rows[0].member || rows[0].owner;
      });
      if (yes) admitted += 1;
    }
    const n = await as(userId, async () => {
      const { rows } = await db.query('select count(*)::int as n from eden_api.my_workspaces()');
      return rows[0].n;
    });
    if (n) listed += 1;
  }
  if (admitted) problems.push(`${admitted} owner-workspace pair${admitted === 1 ? '' : 's'} admitted`);
  if (listed) problems.push(`${listed} owner${listed === 1 ? '' : 's'} listed a workspace`);
  return {
    name: `${OWNER_GATE_CHECK}: ${owners.length} owner${owners.length === 1 ? '' : 's'} × ${workspaces.length} workspaces, is_member false, no workspace listed`,
    ok: problems.length === 0,
    problems,
  };
}
