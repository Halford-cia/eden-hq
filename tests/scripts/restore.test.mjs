// Clean-restore acceptance (review P1-1, P1-2): the worker's own dump
// commands against a local copy of a seeded project, then the real
// `restore:apply` and `restore:verify` scripts into a NEW, empty project,
// with native psql / pg_dump / pg_restore 17+ talking to local PGlite over
// 127.0.0.1. Both databases run as the non-superuser migration role, as
// hosted Supabase's postgres does. SYNTHETIC data only.
//
// Needs the PostgreSQL client tools on PATH (docs/SETUP.md, "What you need";
// CI installs postgresql-client-17).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import {
  freshDb, emptyProject, seedCast, asUser, asAdmin, rpc, MIGRATOR, reopenAs, repoRoot, migrationFiles, createAuthUser,
} from '../db/harness.mjs';
import {
  dumpCommands, edenRolesOnly, snapshotFacts, buildManifest, completeMarker,
} from '../../backup/lib.mjs';
import {
  parseRoster, applyRoster, showRoster, formatShow, ownerPeopleCount, OWNER_PEOPLE_LINE,
} from '../../scripts/lib/roster-core.mjs';

const HOST = '127.0.0.1';

function run(cmd, args, { input, env } = {}) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => done({ code: 127, stdout: Buffer.alloc(0), stderr: String(e.message) }));
    child.on('close', (code) => done({ code, stdout: Buffer.concat(out), stderr: err }));
    // A child that refuses before its prompt closes stdin early: the write
    // then fails with EPIPE, which is not the result (review round 6,
    // hardening). The exit status and output are what the tests check.
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

// A local connection string. PGlite accepts any password; it is set through
// URL so no connection-string-with-password literal sits in this public file.
function localUrl(port) {
  const u = new URL(`postgresql://${HOST}:${port}/template1?sslmode=disable`);
  u.username = MIGRATOR;
  u.password = 'local-only';
  return u.toString();
}

async function serve(db) {
  const server = new PGLiteSocketServer({ db, port: 0, host: HOST });
  await server.start();
  const { port } = server.server.address();
  return { server, url: localUrl(port) };
}

/** A new hosted project: Supabase's schemas and pg_graphql, nothing of Eden. */
async function newProject({ authWrites = true, seed = '' } = {}) {
  const db = await emptyProject();
  // Rows the platform wrote before postgres connects (Storage uploads go
  // through Storage's own role, past row-level security).
  if (seed) await db.exec(seed);
  // Hosted postgres may write Auth rows; the local model grants the same.
  if (authWrites) await db.exec(`grant insert, update, delete on auth.users, auth.identities to ${MIGRATOR}`);
  // Hosted postgres may read Storage's tables (restore:apply counts their
  // rows before its first change, review round 4, Fix 3). Row-level security
  // still hides the rows from it here, so the check must not trust the count.
  await db.exec(`grant select on storage.objects to ${MIGRATOR}`);
  return reopenAs(db, MIGRATOR);
}

// Review round 4, Fix 3: restore:apply takes the private project register and
// restores only into the entry it names as a closed drill, replacement or
// rehearsal. Synthetic refs (20 characters, as Supabase's are).
const DRILL_REF = 'syntheticdrill000001';
const PROD_REF = 'syntheticprod0000001';
const registerDir = mkdtempSync(join(tmpdir(), 'eden-register-'));
let registerCount = 0;
function registerFile(lines) {
  registerCount += 1;
  const f = join(registerDir, `register-${registerCount}.csv`);
  writeFileSync(f, ['ref,publishable_key,purpose,state', ...lines].join('\n'));
  return f;
}
const DRILL_REGISTER = () => registerFile([
  `${PROD_REF},sb_publishable_SYNTHETICprod,production,closed`,
  `${DRILL_REF},sb_publishable_SYNTHETICdrill,drill,closed`,
]);
/** The flags a drill restore into a local copy needs. */
const drill = (register = DRILL_REGISTER(), ref = DRILL_REF) => ['--register', register, '--target', ref];

const restoreApply = (dir, url, extra = []) => run(process.execPath,
  [join(repoRoot, 'scripts', 'restore-apply.mjs'), dir, ...extra], { input: `${url}\n` });
const restoreVerify = (dir, url, extra = []) => run(process.execPath,
  [join(repoRoot, 'scripts', 'restore-verify.mjs'), dir, ...extra], { input: `${url}\n` });

let tools = true;
let source;
let sourceServer;
let setDir;
let manifest;
let cast;

beforeAll(async () => {
  for (const t of ['psql', 'pg_dump', 'pg_restore', 'pg_dumpall']) {
    const r = await run(t, ['--version']);
    if (r.code !== 0 || Number((String(r.stdout).match(/\(PostgreSQL\)\s+(\d+)/) || [])[1]) < 17) tools = false;
  }
  if (!tools) return;

  // The serving project: seeded, then reopened as the migration role.
  let db = await freshDb();
  cast = await seedCast(db);
  const [p] = await asUser(db, cast.owner.id, (tx) =>
    rpc(tx, 'create_project', { p_workspace_id: cast.ws.home_building, p_name: 'SYNTHETIC Restore build' }));
  const [t] = await asUser(db, cast.owner.id, (tx) =>
    rpc(tx, 'create_task', { p_project_id: p.id, p_kind: 'task', p_title: 'SYNTHETIC Restore task' }));
  await asUser(db, cast.owner.id, (tx) => rpc(tx, 'add_update', { p_task_id: t.id, p_body: 'SYNTHETIC note' }));
  await asUser(db, cast.owner.id, (tx) => rpc(tx, 'create_contact', {
    p_workspace_id: cast.ws.home_building, p_display_name: 'SYNTHETIC Framing crew', p_kind: 'vendor',
  }));
  await asAdmin(db, (tx) => tx.query(
    `insert into eden.task_budgets (task_id, workspace_id, project_id, estimated_cents) values ($1, $2, $3, 4200)`,
    [t.id, cast.ws.home_building, p.id]));
  source = await reopenAs(db, MIGRATOR);
  db = null;
  ({ server: sourceServer } = await serve(source));
  ({ setDir, manifest } = await writeSet(source, localUrl(sourceServer.server.address().port)));
}, 240_000);

/** The worker's dump commands (without its exported snapshot), as a decrypted set folder. */
async function writeSet(src, url) {
  const dir = mkdtempSync(join(tmpdir(), 'eden-set-'));
  const files = [];
  for (const step of dumpCommands({ dbUrl: url })) {
    const r = await run(step.cmd, step.args);
    if (r.code !== 0) throw new Error(`${step.cmd} for ${step.name} exited ${r.code}: ${r.stderr.split('\n')[0]}`);
    const buf = step.name === 'roles.sql' ? Buffer.from(edenRolesOnly(r.stdout.toString('utf8'))) : r.stdout;
    writeFileSync(join(dir, step.name), buf);
    files.push({ name: step.name, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') });
  }
  const facts = await snapshotFacts(src);
  const m = buildManifest({ stage: 1, facts, files });
  const manifestBuf = Buffer.from(JSON.stringify(m, null, 2));
  writeFileSync(join(dir, 'manifest.json'), manifestBuf);
  // The worker's last object, copied into the decrypted folder (SETUP.md 11.4).
  writeFileSync(join(dir, 'COMPLETE'), completeMarker(manifestBuf));
  return { setDir: dir, manifest: m };
}

afterAll(async () => {
  await sourceServer?.stop();
});

describe('clean restore with the native tools, as a non-superuser', () => {
  it('the client tools are installed (17 or later)', () => {
    expect(tools, 'install the PostgreSQL 17+ client tools: docs/SETUP.md, "What you need"').toBe(true);
  });

  it('the set holds the four Stage 1 files and the roles file names only Eden roles', () => {
    if (!tools) return;
    expect(manifest.files.map((f) => f.name).sort()).toEqual(['auth.dump', 'eden.dump', 'migrations.dump', 'roles.sql']);
    expect(readFileSync(join(setDir, 'roles.sql'), 'utf8')).toBe('CREATE ROLE eden_membership_reader NOLOGIN NOINHERIT;\n');
  });

  it('restore:apply into a new project succeeds; restore:verify passes; owners, ledger and gate are right', async () => {
    if (!tools) return;
    const target = await newProject();
    const { server, url } = await serve(target);
    try {
      const applied = await restoreApply(setDir, url, ['--show-errors', ...drill()]);
      const out = `${applied.stdout}${applied.stderr}`;
      expect(out, out).toContain('restore:apply finished');
      expect(applied.code).toBe(0);

      const verified = await restoreVerify(setDir, url);
      const vout = `${verified.stdout}${verified.stderr}`;
      expect(vout, vout).toContain('restore:verify PASSED');
      expect(vout).not.toContain('FAIL ');
      // Review round 4, Fix 4 (spec "Restore and cutover" step 4): every
      // restored owner, as auth.uid(), is no member of either workspace.
      expect(vout).toContain('PASS  the closed gate holds for every restored owner: 4 owners × 2 workspaces, is_member false, no workspace listed');
      expect(verified.code).toBe(0);

      // Review round 2, P1-2: the set holds every Auth account. The cast's
      // roster shows six people; the seventh signed in and is pending. Checked
      // against the six, the copy fails; against all seven, it passes.
      const accDir = mkdtempSync(join(tmpdir(), 'eden-accounts-'));
      const accountsFile = (people) => {
        const f = join(accDir, `accounts-${people.length}.csv`);
        writeFileSync(f, ['user_id,google_subject', ...people.map((u) => `${u.id},${u.subject}`)].join('\n'));
        return f;
      };
      const six = [...cast.owners, cast.manager, cast.homeMember];
      const short = await restoreVerify(setDir, url, ['--expected-accounts', accountsFile(six)]);
      const sout = `${short.stdout}${short.stderr}`;
      expect(sout).toContain('FAIL  Auth users and identities are exactly the expected test accounts');
      expect(sout).toContain('1 Auth user is not an expected test account');
      expect(sout).toContain('restore:verify FAILED');
      expect(short.code).toBe(1);
      for (const u of [...six, cast.stranger]) {
        expect(sout).not.toContain(u.id);
        expect(sout).not.toContain(u.subject);
      }
      const exact = await restoreVerify(setDir, url, ['--expected-accounts', accountsFile([...six, cast.stranger])]);
      const eout = `${exact.stdout}${exact.stderr}`;
      expect(eout, eout).toContain('PASS  Auth users and identities are exactly the expected test accounts');
      expect(exact.code).toBe(0);
    } finally {
      await server.stop();
    }
    // Read back directly. PGlite is one shared backend: the tools' session
    // settings (row_security = off) outlive their connections there, unlike
    // on a real server, so they are reset first.
    await target.exec('reset all');
    const owner = await target.query(
      `select pg_get_userbyid(proowner) as owner from pg_proc where proname = 'is_member'`);
    expect(owner.rows).toEqual([{ owner: 'eden_membership_reader' }]);
    const create = await target.query(
      `select has_schema_privilege('eden_membership_reader', 'eden_private', 'CREATE') as c`);
    expect(create.rows[0].c).toBe(false);
    const ledger = await target.query('select version from supabase_migrations.schema_migrations order by 1');
    expect(ledger.rows.map((r) => r.version)).toEqual(migrationFiles().map((f) => f.split('_')[0]));
    expect((await target.query(`select count(*)::int as n from pg_extension where extname = 'pg_graphql'`)).rows[0].n).toBe(0);

    // Closed gate: an owner gets nothing. Opened (after roster:apply in the
    // drill): the owner reads the task and the money row, a member no money.
    expect(await asUser(target, cast.owner.id, (tx) => rpc(tx, 'my_workspaces'))).toEqual([]);
    // The gate row is absent (never in a set); open it the way access:open does.
    await asAdmin(target, (tx) => tx.query(
      `insert into eden_private.access_gate (id, is_open, changed_by) values (1, true, 'test')
       on conflict (id) do update set is_open = true`));
    const ws = await asUser(target, cast.owner.id, (tx) => rpc(tx, 'my_workspaces'));
    expect(ws.map((w) => w.kind).sort()).toEqual(['home_building', 'stay_eden_ops']);
    const money = await asUser(target, cast.owner.id, (tx) => tx.query('select estimated_cents from eden.task_budgets'));
    expect(money.rows.map((r) => Number(r.estimated_cents))).toEqual([4200]);
    const hidden = await asUser(target, cast.homeMember.id, (tx) => tx.query('select estimated_cents from eden.task_budgets'));
    expect(hidden.rows).toEqual([]);
    await target.close();
  });

  it('refuses a database that already holds Eden (never in place)', async () => {
    if (!tools) return;
    const url = localUrl(sourceServer.server.address().port);
    const r = await restoreApply(setDir, url, drill());
    expect(`${r.stdout}${r.stderr}`).toMatch(/already holds Eden/);
    expect(r.code).toBe(1);
  });

  it('stops at the first failed step and runs none after it', async () => {
    if (!tools) return;
    // A project where postgres may not write Auth rows: the Auth step must
    // fail. (An Auth row already there is now refused before any step.)
    const target = await newProject({ authWrites: false });
    const { server, url } = await serve(target);
    let r;
    try {
      r = await restoreApply(setDir, url, drill());
    } finally {
      await server.stop();
    }
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain('FAILED  restore Auth users and identities');
    expect(out).toContain('Stopped at the first error');
    expect(out).not.toContain('restore the Eden schemas and rows');
    expect(r.code).toBe(1);
    // Nothing of Eden arrived, and the Auth step left no partial rows.
    expect((await target.query(`select count(*)::int as n from pg_namespace where nspname = 'eden'`)).rows[0].n).toBe(0);
    expect((await target.query('select count(*)::int as n from auth.users')).rows[0].n).toBe(0);
    await target.close();
  });

  // Review round 3, P1-2: every file present and intact, but the worker never
  // wrote COMPLETE (its last upload failed). Neither script reaches a database.
  it('refuses a set without its COMPLETE marker before connecting to anything', async () => {
    if (!tools) return;
    const unmarked = mkdtempSync(join(tmpdir(), 'eden-set-'));
    for (const name of ['manifest.json', ...manifest.files.map((f) => f.name)]) {
      writeFileSync(join(unmarked, name), readFileSync(join(setDir, name)));
    }
    const unused = 'postgresql://unused@127.0.0.1:1/none';
    const a = await restoreApply(unmarked, unused);
    const aout = `${a.stdout}${a.stderr}`;
    expect(aout).toContain('FAIL  the set ends in its COMPLETE marker (the backup finished)');
    expect(aout).toContain('Nothing was restored');
    expect(aout).not.toContain('OK      ');
    expect(a.code).toBe(1);
    const v = await restoreVerify(unmarked, unused);
    const vout = `${v.stdout}${v.stderr}`;
    expect(vout).toContain('FAIL  the set ends in its COMPLETE marker (the backup finished)');
    expect(vout).toContain('restore:verify FAILED');
    expect(v.code).toBe(1);
    // A marker certifying another manifest is refused the same way.
    writeFileSync(join(unmarked, 'COMPLETE'), completeMarker(Buffer.from('{"SYNTHETIC":"other"}')));
    const b = await restoreApply(unmarked, unused);
    expect(`${b.stdout}${b.stderr}`).toContain('FAIL  the COMPLETE marker certifies this manifest');
    expect(b.code).toBe(1);
  });

  it('refuses an incomplete set folder before connecting to anything', async () => {
    if (!tools) return;
    const partial = mkdtempSync(join(tmpdir(), 'eden-set-'));
    writeFileSync(join(partial, 'manifest.json'), JSON.stringify(manifest));
    const r = await restoreApply(partial, 'postgresql://unused@127.0.0.1:1/none');
    expect(`${r.stdout}${r.stderr}`).toContain('FAIL  set file eden.dump is present');
    expect(r.code).toBe(1);
  });
});

describe('restore:apply refuses the wrong target before its first change (review round 4, Fix 3)', () => {
  /** A project that is not Eden but is in use: Auth users, a Storage object, an application table. */
  async function populatedProject() {
    // A Storage object postgres cannot see: it may insert (an insert-only
    // policy), never read it back, so a plain count reads 0.
    const target = await newProject({
      seed: `grant insert on storage.objects to ${MIGRATOR};
        create policy synthetic_insert_only on storage.objects for insert to ${MIGRATOR} with check (true);`,
    });
    await target.query(`insert into storage.objects (bucket_id, name) values ('SYNTHETIC-bucket', 'SYNTHETIC-file')`);
    expect((await target.query('select count(*)::int as n from storage.objects')).rows[0].n).toBe(0);
    await target.query(`insert into auth.users (id, email) values ('00000000-0000-4000-8000-00000000a001', 'someone@example.test')`);
    await target.query(`insert into auth.identities (provider_id, user_id, provider) values ('SYNTHETIC-sub', '00000000-0000-4000-8000-00000000a001', 'google')`);
    await target.exec('create table public.synthetic_orders (id int primary key, note text); insert into public.synthetic_orders values (1, \'SYNTHETIC\');');
    return target;
  }

  async function expectIntact(target) {
    await target.exec('reset all');
    expect((await target.query(`select count(*)::int as n from pg_extension where extname = 'pg_graphql'`)).rows[0].n).toBe(1);
    expect((await target.query(`select count(*)::int as n from pg_roles where rolname like 'eden\\_%'`)).rows[0].n).toBe(0);
    expect((await target.query(`select count(*)::int as n from pg_namespace where nspname like 'eden%'`)).rows[0].n).toBe(0);
  }

  it('a populated non-Eden project, even when registered as the drill: refused, and left exactly as it was', async () => {
    if (!tools) return;
    const target = await populatedProject();
    const { server, url } = await serve(target);
    let r;
    try {
      r = await restoreApply(setDir, url, drill());
    } finally {
      await server.stop();
    }
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain('Refused: that project is not new and empty');
    expect(out).toContain('1 Auth user');
    expect(out).toContain('1 Auth identity');
    // The Storage row is hidden from postgres by row-level security; its
    // size on disk still shows it.
    expect(out).toContain('storage.objects holds or has held rows (row-level security hides them');
    expect(out).toContain('1 table in schema public');
    expect(out).toContain('Nothing was restored');
    expect(out).not.toContain('OK      ');
    expect(out).not.toContain('synthetic_orders');
    expect(out).not.toContain('someone@example.test');
    expect(r.code).toBe(1);
    await expectIntact(target);
    expect((await target.query('select count(*)::int as n from auth.users')).rows[0].n).toBe(1);
    expect((await target.query('select count(*)::int as n from auth.identities')).rows[0].n).toBe(1);
    // Still there (postgres cannot see it past RLS; its size on disk shows it).
    expect((await target.query("select pg_relation_size('storage.objects')::int as n")).rows[0].n).toBeGreaterThan(0);
    expect((await target.query('select note from public.synthetic_orders')).rows).toEqual([{ note: 'SYNTHETIC' }]);
    await target.close();
  });

  it('a project with a migration ledger (Eden migrations pushed there once) is not new: refused', async () => {
    if (!tools) return;
    const target = await newProject();
    await target.exec(`create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      insert into supabase_migrations.schema_migrations (version) values ('20990101000000');`);
    const { server, url } = await serve(target);
    let r;
    try {
      r = await restoreApply(setDir, url, drill());
    } finally {
      await server.stop();
    }
    expect(`${r.stdout}${r.stderr}`).toContain('1 applied migration');
    expect(r.code).toBe(1);
    await expectIntact(target);
    await target.close();
  });

  it('a project that is not the register\'s drill or replacement entry: refused before connecting', async () => {
    if (!tools) return;
    const target = await newProject();
    const { server, url } = await serve(target);
    const cases = [
      [registerFile([`${PROD_REF},sb_publishable_SYNTHETICprod,production,closed`]), DRILL_REF, `${DRILL_REF} is not in the project register`],
      [registerFile([`${DRILL_REF},sb_publishable_SYNTHETICprod,production,closed`]), DRILL_REF, 'the register marks it production'],
      [registerFile([`${DRILL_REF},sb_publishable_SYNTHETICdrill,drill,serving`]), DRILL_REF, 'the register marks it serving'],
      [registerFile([`${DRILL_REF},sb_publishable_SYNTHETICdrill,drill,deleted`]), DRILL_REF, 'the register marks it deleted'],
      [registerFile([`${DRILL_REF},sb_publishable_SYNTHETICdrill,drill,keys removed`]), DRILL_REF, 'the register marks it keys removed'],
    ];
    try {
      for (const [reg, ref, why] of cases) {
        const r = await restoreApply(setDir, url, drill(reg, ref));
        const out = `${r.stdout}${r.stderr}`;
        expect(out, why).toContain(why);
        expect(out).toContain('Nothing was restored');
        expect(out).not.toContain('OK      ');
        expect(r.code).toBe(1);
      }
    } finally {
      await server.stop();
    }
    await expectIntact(target);
    await target.close();
  });

  it('without the register, or with a --target the string contradicts: refused before connecting', async () => {
    if (!tools) return;
    const none = await restoreApply(setDir, 'postgresql://unused@127.0.0.1:1/none');
    expect(`${none.stdout}${none.stderr}`).toContain('Refused: restore:apply needs --register <private project register>');
    expect(none.code).toBe(2);
    // A pooler-form string names its project; an unreachable port proves no connection is tried.
    const pooler = new URL('postgresql://127.0.0.1:1/postgres?sslmode=disable');
    pooler.username = `postgres.${PROD_REF}`;
    const r = await restoreApply(setDir, pooler.toString(), drill());
    expect(`${r.stdout}${r.stderr}`).toContain('Refused: --target does not match the connection string.');
    expect(r.code).toBe(2);
    // The same string with no --target: the register check names the production entry.
    const p = await restoreApply(setDir, pooler.toString(), ['--register', DRILL_REGISTER()]);
    expect(`${p.stdout}${p.stderr}`).toContain('the register marks it production');
    expect(p.code).toBe(1);
  });
});

describe('restore:verify proves the closed gate for every restored owner in both workspaces (review round 4, Fix 4)', () => {
  it('on a database whose gate is open, the owner check fails, naming counts only', async () => {
    if (!tools) return;
    // The seeded source: the same rows, its gate open.
    const url = localUrl(sourceServer.server.address().port);
    const r = await restoreVerify(setDir, url);
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain('FAIL  the closed gate holds for every restored owner: 4 owners × 2 workspaces, is_member false, no workspace listed');
    expect(out).toContain('8 owner-workspace pairs admitted');
    expect(out).toContain('4 owners listed a workspace');
    for (const o of cast.owners) expect(out).not.toContain(o.id);
    expect(out).not.toContain(cast.ws.home_building);
    expect(r.code).toBe(1);
  });
});

// Review round 5, Fix 2: the rehearsal after the rosters are swapped. After
// SETUP.md step 12.4 the test accounts are revoked rows (the roster keeps
// them) and four real owners and the real manager are active: the stand-ins
// here are SYNTHETIC. A later drill (SETUP.md step 14) restores such a set:
// the six-account and four-owner checks of the initial drill cannot hold,
// and must not be what it asks for. Every restored owner, current and
// former, is still checked against both workspaces with the gate closed.
describe('a later drill, after the roster swap, restores and verifies the real-data path (review round 5, Fix 2)', () => {
  let swapped;
  let swappedServer;
  let swappedSet;
  let test;
  let real;

  beforeAll(async () => {
    if (!tools) return;
    let db = await freshDb();
    test = await seedCast(db);
    real = {
      owners: [],
      manager: await createAuthUser(db, 'real-manager'),
    };
    for (const label of ['real-owner-1', 'real-owner-2', 'real-owner-3', 'real-owner-4']) real.owners.push(await createAuthUser(db, label));
    const rows = ['workspace_kind,user_id,google_subject,role,display_name'];
    real.owners.forEach((o, i) => {
      for (const kind of ['home_building', 'stay_eden_ops']) rows.push(`${kind},${o.id},${o.subject},owner,"SYNTHETIC Real owner ${i + 1}"`);
    });
    rows.push(`stay_eden_ops,${real.manager.id},${real.manager.subject},member,"SYNTHETIC Real manager"`);
    await db.query(`set role ${MIGRATOR}`);
    const applied = await applyRoster(db, parseRoster(rows.join('\n') + '\n'));
    await db.query('reset role');
    expect(applied.errors).toEqual([]);
    // SETUP.md 12.4's read-back: the test accounts only as revoked rows.
    const { rows: members } = await asAdmin(db, (tx) => tx.query(
      'select user_id, role, revoked_at is not null as revoked from eden.workspace_members'));
    const testIds = new Set([...test.owners, test.manager, test.homeMember].map((u) => u.id));
    expect(members.filter((m) => testIds.has(m.user_id)).every((m) => m.revoked)).toBe(true);
    expect(members.filter((m) => !m.revoked)).toHaveLength(9);
    swapped = await reopenAs(db, MIGRATOR);
    db = null;
    ({ server: swappedServer } = await serve(swapped));
    swappedSet = await writeSet(swapped, localUrl(swappedServer.server.address().port));
  }, 240_000);

  afterAll(async () => {
    await swappedServer?.stop();
  });

  const GATE_LINE = 'the closed gate holds for every restored owner: 8 owners × 2 workspaces, is_member false, no workspace listed';

  it('the restore passes without the test-account list: every one of the 8 current and former owners is shut out of both workspaces', async () => {
    if (!tools) return;
    const target = await newProject();
    const { server, url } = await serve(target);
    try {
      const applied = await restoreApply(swappedSet.setDir, url, ['--show-errors', ...drill()]);
      expect(`${applied.stdout}${applied.stderr}`).toContain('restore:apply finished');
      expect(applied.code).toBe(0);

      const verified = await restoreVerify(swappedSet.setDir, url);
      const vout = `${verified.stdout}${verified.stderr}`;
      expect(vout, vout).toContain('restore:verify PASSED');
      expect(vout).not.toContain('FAIL ');
      expect(vout).toContain(`PASS  ${GATE_LINE}`);
      expect(vout).toContain('NOTE  who is in the copy was not checked');
      expect(verified.code).toBe(0);

      // The initial drill's six-account check rejects the enrolled people:
      // it is not a check this drill can or should pass.
      const accDir = mkdtempSync(join(tmpdir(), 'eden-accounts-'));
      const f = join(accDir, 'accounts-six.csv');
      const six = [...test.owners, test.manager, test.homeMember];
      writeFileSync(f, ['user_id,google_subject', ...six.map((u) => `${u.id},${u.subject}`)].join('\n'));
      const short = await restoreVerify(swappedSet.setDir, url, ['--expected-accounts', f]);
      const sout = `${short.stdout}${short.stderr}`;
      expect(sout).toContain('FAIL  Auth users and identities are exactly the expected test accounts');
      expect(short.code).toBe(1);
      for (const u of [...six, ...real.owners, real.manager]) {
        expect(sout).not.toContain(u.id);
        expect(sout).not.toContain(u.subject);
      }
    } finally {
      await server.stop();
      await target.close();
    }
  });

  it('control: on the open source, the real owners are admitted and the revoked test owners are not', async () => {
    if (!tools) return;
    const r = await restoreVerify(swappedSet.setDir, localUrl(swappedServer.server.address().port));
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain(`FAIL  ${GATE_LINE}`);
    // 4 real owners × 2 workspaces; the 4 revoked test owners add none.
    expect(out).toContain('8 owner-workspace pairs admitted');
    expect(out).toContain('4 owners listed a workspace');
    expect(r.code).toBe(1);
  });

  it('SETUP.md step 14 asks for what this rehearsal prints, and none of the initial drill\'s synthetic-only steps', () => {
    const doc = readFileSync(join(repoRoot, 'docs', 'SETUP.md'), 'utf8');
    const later = doc.split(/^## /m).find((s) => /^14\. Later restore drills/.test(s));
    expect(later, 'SETUP.md has no step 14, Later restore drills').toBeTruthy();
    expect(later).toContain(GATE_LINE.slice(GATE_LINE.indexOf('8 owners')));
    expect(later).toContain('npm run restore:verify -- <decrypted set folder>');
    expect(later).toContain('NOTE  who is in the copy was not checked');
    for (const s of ['--expected-accounts', 'access:open', 'roster:apply', '4 owners × 2 workspaces']) expect(later).not.toContain(s);
  });

  // Review round 6, Fix 1: step 14.3 compared with "everyone who has ever
  // been an owner, one more for each new owner", which fails a valid restore
  // once an owner becomes a member in both workspaces (the role is replaced,
  // not kept as a revoked owner row). It now compares with the number
  // roster:show prints; this checks that number against restore:verify's.
  it('SETUP.md step 14.3 compares with roster:show\'s owner-row count and shows PASSED before the account note', () => {
    const doc = readFileSync(join(repoRoot, 'docs', 'SETUP.md'), 'utf8');
    const later = doc.split(/^## /m).find((s) => /^14\. Later restore drills/.test(s));
    const step3 = later.slice(later.indexOf('\n3. '), later.indexOf('\n4. '));
    expect(step3).toContain(OWNER_PEOPLE_LINE);
    expect(step3).toContain('npm run roster:show');
    expect(step3).toMatch(/current or revoked/);
    expect(step3).toMatch(/counted once/);
    expect(step3).not.toMatch(/ever held an owner line/);
    expect(step3).not.toMatch(/one more for each owner added/);
    // The order restore-verify.mjs prints: PASSED, then the NOTE line last.
    expect(step3.indexOf('`restore:verify PASSED`')).toBeGreaterThan(-1);
    expect(step3.indexOf('`restore:verify PASSED`')).toBeLessThan(step3.indexOf('NOTE  who is in the copy was not checked'));
    expect(step3).not.toMatch(/must end in `restore:verify PASSED`/);
    // Hank records the count after every roster change, from step 12.4 on.
    const realUsers = doc.split(/^## /m).find((s) => /^12\. Real users/.test(s));
    expect(realUsers).toContain(OWNER_PEOPLE_LINE);
  });

  // Runs last: it changes the swapped source's roster.
  it('two successive owner-to-member changes: roster:show and the restored copy agree, 8 then 7, and the drill passes', async () => {
    if (!tools) return;
    const [o1] = real.owners;
    const roster = (stayRole, homeRole) => {
      const rows = ['workspace_kind,user_id,google_subject,role,display_name'];
      real.owners.forEach((o, i) => {
        rows.push(`home_building,${o.id},${o.subject},${o === o1 ? homeRole : 'owner'},"SYNTHETIC Real owner ${i + 1}"`);
        rows.push(`stay_eden_ops,${o.id},${o.subject},${o === o1 ? stayRole : 'owner'},"SYNTHETIC Real owner ${i + 1}"`);
      });
      rows.push(`stay_eden_ops,${real.manager.id},${real.manager.subject},member,"SYNTHETIC Real manager"`);
      return parseRoster(rows.join('\n') + '\n');
    };
    expect(await ownerPeopleCount(swapped)).toBe(8);
    for (const [stayRole, homeRole, expected] of [['member', 'owner', 8], ['member', 'member', 7]]) {
      const applied = await applyRoster(swapped, roster(stayRole, homeRole));
      expect(applied.errors).toEqual([]);
      expect(applied.applied).toBe(true);
      // What Hank records after the change (SETUP.md 12.4, 14.3).
      const shown = formatShow(await showRoster(swapped), await ownerPeopleCount(swapped));
      expect(shown.split('\n').at(-1)).toBe(`${OWNER_PEOPLE_LINE}: ${expected}`);

      // PGlite is one session: pg_dump's prepared statements from the last
      // set would collide with the next dump's, so they are dropped first.
      await swapped.query('deallocate all');
      const set = await writeSet(swapped, localUrl(swappedServer.server.address().port));
      const target = await newProject();
      const { server, url } = await serve(target);
      try {
        const r = await restoreApply(set.setDir, url, ['--show-errors', ...drill()]);
        expect(`${r.stdout}${r.stderr}`).toContain('restore:apply finished');
        expect(r.code).toBe(0);
        const v = await restoreVerify(set.setDir, url);
        const vout = `${v.stdout}${v.stderr}`;
        expect(vout, vout).toContain(`PASS  the closed gate holds for every restored owner: ${expected} owners × 2 workspaces, is_member false, no workspace listed`);
        expect(vout).not.toContain('FAIL ');
        const lines = String(v.stdout).trimEnd().split('\n');
        expect(lines.at(-2)).toBe('restore:verify PASSED');
        expect(lines.at(-1)).toMatch(/^NOTE {2}who is in the copy was not checked/);
        expect(v.code).toBe(0);
      } finally {
        await server.stop();
        await target.close();
      }
    }
  }, 240_000);
});
