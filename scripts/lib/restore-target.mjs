// Where restore:apply may write (review round 4, Fix 3). A restore drops
// GraphQL, creates roles and imports Auth rows, so before its first change it
// must know that the connection string is the project Hank meant (the
// register's drill, rehearsal or replacement entry, never production) and
// that the project is new: no Eden, no Auth users or identities, no Storage
// objects, no migration ledger, no application tables. Every refusal names
// counts and schema names only, never a row, a table name or an address.

export const RESTORE_PURPOSES = ['drill', 'rehearsal', 'replacement'];

/**
 * The register entry for the target, or the reasons it is not one to
 * restore into. `entries` is parseRegister(...).entries.
 */
export function registerRefusals(entries, ref) {
  const entry = entries.find((e) => e.ref === ref);
  if (!entry) {
    return [`${ref} is not in the project register: add it as a closed drill (or replacement) entry first (docs/SETUP.md step 11.3)`];
  }
  const refusals = [];
  if (!RESTORE_PURPOSES.includes(entry.purpose)) {
    refusals.push(`${ref}: the register marks it ${entry.purpose}; restore only into a new ${RESTORE_PURPOSES.join(', ')} project`);
  }
  if (entry.state !== 'closed') {
    refusals.push(`${ref}: the register marks it ${entry.state}; a restore target is a new project marked closed`);
  }
  return refusals;
}

/** Schemas a new hosted Supabase project holds before anything is built in it. */
export const PLATFORM_SCHEMAS = [
  'auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql', 'graphql_public', 'pgbouncer', 'vault',
  'supabase_functions', 'supabase_migrations', 'net', 'pgsodium', 'pgsodium_masks', 'cron', '_analytics',
  'information_schema', 'pgmq', 'pgmq_public', 'topology', 'tiger', 'tiger_data',
];

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function count(db, sql) {
  const { rows } = await db.query(sql);
  return rows[0].n;
}

async function exists(db, relation) {
  const { rows } = await db.query('select to_regclass($1) is not null as present', [relation]);
  return rows[0].present;
}

/**
 * Reasons the database is not a new, empty project. Read-only. A count that
 * cannot be read is itself a reason (it fails closed).
 */
export async function targetRefusals(db) {
  const eden = await count(db, `select count(*)::int as n from pg_namespace where nspname in ('eden', 'eden_private', 'eden_api')`);
  if (eden > 0) return { inPlace: true, reasons: ['it already holds Eden schemas'] };

  const reasons = [];
  const roles = await count(db, `select count(*)::int as n from pg_roles where rolname like 'eden\\_%'`);
  if (roles) reasons.push(plural(roles, 'Eden role'));

  const rowsIn = [
    ['auth.users', 'Auth user'],
    ['auth.identities', 'Auth identity', 'Auth identities'],
    ['storage.buckets', 'Storage bucket'],
    ['storage.objects', 'Storage object'],
    ['supabase_migrations.schema_migrations', 'applied migration'],
  ];
  for (const [relation, one, many] of rowsIn) {
    if (!(await exists(db, relation))) continue;
    try {
      // A count under row-level security sees only the rows a policy lets
      // through, so it proves emptiness only when this role sees them all.
      const { rows: [seen] } = await db.query(
        `select c.relrowsecurity as rls,
                (r.rolsuper or r.rolbypassrls or pg_has_role(current_user, c.relowner, 'USAGE')) as sees_all
           from pg_class c, pg_roles r
          where c.oid = to_regclass($1) and r.rolname = current_user`, [relation]);
      if (!seen.rls || seen.sees_all) {
        const n = await count(db, `select count(*)::int as n from ${relation}`);
        if (n) reasons.push(plural(n, one, many));
      } else {
        // The table's size on disk and its statistics see rows whatever the
        // policies say. A table that never held a row takes no space.
        const { rows: [st] } = await db.query(
          `select pg_relation_size(to_regclass($1))::bigint > 0
                  or coalesce((select n_live_tup + n_tup_ins from pg_stat_all_tables where relid = to_regclass($1)), 0) > 0 as used`,
          [relation]);
        if (st.used) reasons.push(`${relation} holds or has held rows (row-level security hides them from this role)`);
      }
    } catch {
      reasons.push(`${relation} cannot be read to confirm it is empty`);
    }
  }

  const { rows } = await db.query(
    `select n.nspname as schema, count(*)::int as n
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm', 'f')
        and n.nspname <> all ($1::text[])
        and n.nspname not like 'pg\\_%'
      group by 1 order by 1`,
    [PLATFORM_SCHEMAS],
  );
  for (const r of rows) reasons.push(`${plural(r.n, 'table')} in schema ${r.schema}`);
  return { inPlace: false, reasons };
}
