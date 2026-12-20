// The hosted Realtime acceptance check (review round 3, P1-5; round 4,
// Blocker 2 and Fix 2): its logic, with Owner A's synthetic changes and every
// membership read made through the real operations on the local migrations,
// and stand-in Realtime subscribers. Hosted Realtime delivery itself is
// Hank's run (docs/SETUP.md step 9.8). SYNTHETIC data.

import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  freshDb, seedCast, asUser, asAdmin, rpc, setGate, repoRoot,
} from '../db/harness.mjs';
import { fakeSupabase } from '../web/fake-supabase.mjs';
import {
  runRealtimeCheck, subscriptionsFor, EDEN_TABLES, isServerDenial,
} from '../../scripts/lib/realtime-core.mjs';

let db;
let cast;
const N = subscriptionsFor().length;

beforeAll(async () => {
  db = await freshDb();
  cast = await seedCast(db);
  for (const [ws, name] of [[cast.ws.home_building, 'SYNTHETIC Test build'], [cast.ws.stay_eden_ops, 'SYNTHETIC Test cottage']]) {
    await asUser(db, cast.owner.id, (tx) => rpc(tx, 'create_project', { p_workspace_id: ws, p_name: name }));
  }
});

// What realtime-js passes to a subscribe callback in each case
// (node_modules/@supabase/realtime-js, RealtimeChannel.subscribe and
// normalizeChannelError): a server's join refusal carries the reply payload
// as its cause; a transport failure carries an Event, a close code or nothing.
// The server's join refusal is `{ reason: "Code: message" }`
// (realtime RealtimeWeb.RealtimeChannel.JoinErrors.reply); realtime-js turns
// it into Error(Object.values(reply).join(', '), { cause: reply }).
const serverReply = (code, message) => {
  const reason = `${code}: ${message}`;
  return new Error(reason, { cause: { reason } });
};
// The codes realtime's ErrorCatalog gives a Postgres-changes join refusal.
// With postgres_changes_options.wait the server retries a failed subscribe
// until its wait runs out, so RealtimeDisabledForConfiguration at the join is
// only the permanent kind (invalid params: a table not in the publication).
const REPLY = {
  REFUSED: () => serverReply('RealtimeDisabledForConfiguration', 'Unable to subscribe to changes with given parameters (SYNTHETIC)'),
  WAIT_TIMEOUT: () => serverReply('PostgresChangesSubscribeTimeout', 'Timed out after 15000ms waiting for the postgres_changes subscription'),
  SERVICE: () => serverReply('UnableToSubscribeToPostgres', 'SYNTHETIC exception'),
  UNAUTHORIZED: () => serverReply('Unauthorized', 'SYNTHETIC refusal'),
};
const serverDenial = REPLY.UNAUTHORIZED;
const transportError = () => new Error('channel error: connection lost');
// The system messages realtime pushes after a join on a channel with
// Postgres-changes bindings (realtime_channel.ex push_system_message).
const PG_OK = { extension: 'postgres_changes', status: 'ok', message: 'Subscribed to PostgreSQL', channel: 'SYNTHETIC' };
const PG_ERROR = {
  extension: 'postgres_changes', status: 'error', message: 'Unable to subscribe to changes with given parameters (SYNTHETIC)', channel: 'SYNTHETIC',
};

/**
 * A stand-in subscriber with its own identity (memberships come from the
 * local database as that user). Options:
 *   status   how each Postgres-changes channel answers its join:
 *            'SUBSCRIBED', a server refusal ('REFUSED': the expected
 *            RealtimeDisabledForConfiguration; 'WAIT_TIMEOUT', 'SERVICE',
 *            'UNAUTHORIZED'), 'CHANNEL_ERROR' (transport), 'TIMED_OUT',
 *            'CLOSED' or 'SILENT' (never answers)
 *   pg       after a SUBSCRIBED join, what the server then says about the
 *            Postgres subscription: 'ok' ("Subscribed to PostgreSQL"),
 *            'none' (never confirmed: still connecting), 'error' (a service
 *            error) or 'retry' (a service error, then ok after a retry)
 *   pgOnChanges  'error': each Postgres subscription reports a service error
 *            once Owner A writes
 *   control  how the control channel answers (default: joins, unless the
 *            whole connection is down: TIMED_OUT / SILENT / CLOSED / CHANNEL_ERROR)
 *   echo     'always' | 'never' | 'until-changes' (the connection dies once
 *            Owner A starts writing)
 *   dropOnChanges  every joined channel reports CLOSED once Owner A writes
 *   leak     each change Owner A makes is delivered to every binding
 */
function subscriber(user, {
  status = 'SUBSCRIBED', pg = 'ok', pgOnChanges = null, control, echo = 'always', dropOnChanges = false, leak = false,
} = {}) {
  const connectionDown = ['TIMED_OUT', 'SILENT', 'CLOSED', 'CHANNEL_ERROR'].includes(status);
  const controlStatus = control || (connectionDown ? status : 'SUBSCRIBED');
  const bindings = [];
  const channels = [];
  const callbacks = [];
  const opened = [];
  const systemHandlers = [];
  let alive = true;
  const base = fakeSupabase(db, () => user);
  const answer = (cb, st) => {
    if (st === 'SILENT') return;
    if (REPLY[st]) cb('CHANNEL_ERROR', REPLY[st]());
    else if (st === 'CHANNEL_ERROR') cb('CHANNEL_ERROR', transportError());
    else cb(st);
  };
  const system = (own, msg) => { for (const b of own) if (b.type === 'system') b.cb(msg); };
  const sub = {
    bindings,
    channels,
    opened,
    leak,
    schema: (name) => base.schema(name),
    onOwnerWrite() {
      if (echo === 'until-changes') alive = false;
      if (dropOnChanges) {
        alive = false;
        for (const cb of callbacks) cb('CLOSED');
      }
      if (pgOnChanges === 'error') for (const own of systemHandlers) system(own, PG_ERROR);
    },
    channel(name, opts) {
      const isControl = !!opts?.config?.broadcast?.self;
      opened.push({ name, opts, isControl });
      const own = [];
      const ch = {
        name,
        on(type, filter, cb) {
          own.push({ type, filter, cb });
          if (!isControl) bindings.push({ type, filter, cb });
          return ch;
        },
        subscribe(cb) {
          channels.push(name);
          callbacks.push(cb);
          setTimeout(() => {
            answer(cb, isControl ? controlStatus : status);
            if (isControl || status !== 'SUBSCRIBED') return;
            systemHandlers.push(own);
            if (pg === 'ok') system(own, PG_OK);
            else if (pg === 'error') system(own, PG_ERROR);
            else if (pg === 'retry') {
              system(own, PG_ERROR);
              setTimeout(() => system(own, PG_OK), 5);
            }
          }, 0);
          return ch;
        },
        async send(msg) {
          if (!isControl) return 'error';
          if (echo === 'never' || !alive) return 'ok';
          setTimeout(() => {
            for (const b of own) if (b.type === 'broadcast' && b.filter.event === msg.event) b.cb(msg);
          }, 0);
          return 'ok';
        },
      };
      return ch;
    },
    async removeAllChannels() {
      for (const cb of callbacks) cb('CLOSED');
      channels.length = 0;
    },
  };
  return sub;
}

/** Owner A through the real operations; each write is offered to the subscribers. */
function ownerClient(user, subs) {
  const base = fakeSupabase(db, () => user);
  return {
    schema(name) {
      const s = base.schema(name);
      return {
        async rpc(fn, args) {
          const r = await s.rpc(fn, args);
          if (!r.error && !['my_workspaces', 'list_projects'].includes(fn)) {
            for (const sub of subs) {
              sub.onOwnerWrite();
              if (sub.leak) for (const b of sub.bindings) if (b.type === 'postgres_changes') b.cb({ SYNTHETIC: true });
            }
          }
          return r;
        },
      };
    },
  };
}

const fast = {
  // Generous timeouts: the local database is slow under a parallel run, and
  // a stand-in that answers at all answers within a few milliseconds.
  listenMs: 20, joinMs: 1000, probeMs: 1000, probeEveryMs: 10, wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const NAMES = ['signed-out client', 'Manager', 'Helper'];
const right = () => [null, cast.manager, cast.homeMember];

/** subs[i] stands as NAMES[i]. */
function run(subs, { owner = cast.owner, stamp = 'SYNTHETIC-stamp' } = {}) {
  return runRealtimeCheck({
    ...fast,
    stamp,
    clients: { owner: ownerClient(owner, subs), subscribers: subs.map((client, i) => ({ name: NAMES[i], client })) },
  });
}

/** The three right identities, each with the same options. */
const three = (opts) => right().map((u) => subscriber(u, opts));

async function madeWithStamp(stamp) {
  const { rows } = await asAdmin(db, (tx) => tx.query(
    'select count(*)::int as n from eden.tasks where title = $1', [`SYNTHETIC realtime check ${stamp}`]));
  return rows[0].n;
}

describe('realtime:check (review round 3, P1-5)', () => {
  it('subscribes to every Eden table and every Eden schema', async () => {
    const { rows } = await asAdmin(db, (tx) => tx.query(
      `select schemaname, tablename from pg_tables where schemaname like 'eden%' order by 1, 2`));
    expect(EDEN_TABLES.map(([s, t]) => `${s}.${t}`).sort()).toEqual(rows.map((r) => `${r.schemaname}.${r.tablename}`).sort());
    const labels = subscriptionsFor().map((s) => s.label);
    for (const r of rows) expect(labels).toContain(`${r.schemaname}.${r.tablename}`);
    expect(labels).toEqual(expect.arrayContaining(['eden.*', 'eden_private.*', 'eden_api.*']));
  });

  it('zero deliveries to all three working subscribers after changes in both workspaces: PASS', async () => {
    const subs = three();
    const r = await run(subs);
    expect(r.lines.at(-1)).toBe('realtime:check PASSED');
    expect(r.ok).toBe(true);
    expect(r.changes).toEqual(['home_building', 'stay_eden_ops']);
    for (const s of subs) {
      // Every subscription bound, on its own channel; cleaned up afterwards.
      const pc = s.bindings.filter((b) => b.type === 'postgres_changes');
      expect(pc.map((b) => b.filter)).toEqual(subscriptionsFor().map((x) => x.filter));
      expect(s.channels).toEqual([]);
    }
    expect(r.lines.find((l) => l.includes('Helper:'))).toMatch(
      new RegExp(`^PASS {2}Helper: 0 changes delivered \\(${N} channels: ${N} active; connection echoed (\\d+) of \\1 probes\\)$`));
    // The changes were real and were cleaned up: one archived Done item per workspace.
    const { rows } = await asAdmin(db, (tx) => tx.query(
      `select workspace_id, status, archived_at is not null as archived from eden.tasks where title = 'SYNTHETIC realtime check SYNTHETIC-stamp'`));
    expect(rows.map((x) => x.workspace_id).sort()).toEqual([cast.ws.home_building, cast.ws.stay_eden_ops].sort());
    expect(rows.every((x) => x.status === 'done' && x.archived)).toBe(true);
  });

  it('one delivery to the Helper fails the check, naming the subscriber and the count only', async () => {
    const subs = [subscriber(null), subscriber(cast.manager), subscriber(cast.homeMember, { leak: true })];
    const r = await run(subs);
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe('realtime:check FAILED');
    expect(r.lines.find((l) => l.includes('Helper:'))).toMatch(/^FAIL {2}Helper: \d+ changes delivered/);
    expect(r.lines.find((l) => l.includes('Manager:'))).toMatch(/^PASS/);
    const out = r.lines.join('\n');
    for (const secret of [cast.owner.id, cast.homeMember.id, cast.ws.home_building, 'SYNTHETIC Test build', 'realtime check']) {
      expect(out).not.toContain(secret);
    }
  });

  it('a changes token that is not an owner of both workspaces is refused before anything is subscribed', async () => {
    const subs = three();
    const r = await run(subs, { owner: cast.manager });
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toBe('FAIL  the changes token is not an owner of home_building');
    expect(subs.every((s) => s.bindings.length === 0)).toBe(true);
  });

  it('changes that cannot be made (gate closed) fail the check: zero deliveries proves nothing then', async () => {
    await setGate(db, false);
    try {
      const r = await run(three());
      expect(r.ok).toBe(false);
      expect(r.lines.at(-1)).toBe('realtime:check FAILED');
    } finally {
      await setGate(db, true);
    }
  });

  it('the script refuses a secret key before connecting to anything', () => {
    const res = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'realtime-check.mjs')], {
      input: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co\nsb_secret_SYNTHETIC\n', encoding: 'utf8',
    });
    expect(`${res.stdout}${res.stderr}`).toContain('Refused: use the publishable key, never the secret key.');
    expect(`${res.stdout}${res.stderr}`).not.toContain('sb_secret_SYNTHETIC');
    expect(res.status).toBe(2);
  });
});

describe('realtime:check needs a working connection for every subscriber (review round 4, Blocker 2)', () => {
  const lineFor = (r, name) => r.lines.find((l) => l.includes(`${name}:`));

  it('all 33 joins TIMED_OUT (the reviewer\'s WebSocket outage): FAIL', async () => {
    const r = await run(three({ status: 'TIMED_OUT' }));
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe('realtime:check FAILED');
    for (const n of NAMES) {
      expect(lineFor(r, n)).toMatch(new RegExp(`^FAIL {2}${n}: 0 changes delivered \\(${N} channels: ${N} timed out;`));
      expect(lineFor(r, n)).toContain(`${N} subscriptions not answered by the server`);
      expect(lineFor(r, n)).toContain('control channel timed out');
    }
  });

  it('every join silent: FAIL, "no answer"', async () => {
    const r = await run(three({ status: 'SILENT' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toMatch(new RegExp(`^FAIL .*${N} no answer`));
  });

  it('Postgres-changes joins time out while the control channel works: still FAIL', async () => {
    const r = await run(three({ status: 'TIMED_OUT', control: 'SUBSCRIBED' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toContain(`${N} subscriptions not answered by the server`);
  });

  it('a transport error is not a denial: FAIL', async () => {
    const r = await run(three({ status: 'CHANNEL_ERROR', control: 'SUBSCRIBED' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toMatch(new RegExp(`${N} transport error`));
  });

  it('a closed channel at join: FAIL', async () => {
    const r = await run(three({ status: 'CLOSED', control: 'SUBSCRIBED' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toMatch(new RegExp(`${N} closed`));
  });

  it('the server refusing every subscription as not enabled for Realtime, on a working connection, with nothing delivered: PASS, "refused"', async () => {
    const r = await run(three({ status: 'REFUSED' }));
    expect(r.ok).toBe(true);
    expect(r.lines.at(-1)).toBe('realtime:check PASSED');
    for (const n of NAMES) {
      expect(lineFor(r, n)).toMatch(new RegExp(`^PASS {2}${n}: 0 changes delivered \\(${N} channels: ${N} refused \\(RealtimeDisabledForConfiguration\\);`));
    }
  });

  it('the connection dies once the changes start (echo stops): FAIL, probes named', async () => {
    const r = await run(three({ echo: 'until-changes' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toMatch(/connection echoed 1 of \d+ probes/);
  });

  it('every channel closes while listening: FAIL, dropped', async () => {
    const r = await run(three({ dropOnChanges: true }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toContain(`${N} subscriptions dropped while listening`);
  });

  it('a control channel that joins but never echoes: FAIL', async () => {
    const r = await run(three({ echo: 'never' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toMatch(/connection echoed 0 of \d+ probes/);
  });

  it('one subscriber down, the others fine: FAIL names only that one', async () => {
    const subs = [subscriber(null), subscriber(cast.manager, { status: 'TIMED_OUT' }), subscriber(cast.homeMember)];
    const r = await run(subs);
    expect(r.ok).toBe(false);
    expect(lineFor(r, 'Manager')).toMatch(/^FAIL/);
    expect(lineFor(r, 'Helper')).toMatch(/^PASS/);
    expect(lineFor(r, 'signed-out client')).toMatch(/^PASS/);
  });

  it('a server denial is told apart from transport failures by realtime-js\'s own shapes', () => {
    expect(isServerDenial(serverDenial())).toBe(true);
    expect(isServerDenial(transportError())).toBe(false);
    expect(isServerDenial(new Error('channel error: transport failure', { cause: { type: 'error' } }))).toBe(false);
    expect(isServerDenial(new Error('socket closed: 1006', { cause: { code: 1006 } }))).toBe(false);
    expect(isServerDenial(new Error('mismatch between server and client bindings for postgres changes'))).toBe(false);
    expect(isServerDenial(new Error('error', { cause: {} }))).toBe(false);
    expect(isServerDenial(undefined)).toBe(false);
  });
});

describe('realtime:check checks who each subscriber is before writing (review round 4, Fix 2)', () => {
  async function refusedBeforeWriting(subs, stamp, re) {
    const r = await run(subs, { stamp });
    expect(r.ok).toBe(false);
    expect(r.lines.find((l) => l.startsWith('FAIL'))).toMatch(re);
    expect(subs.every((s) => s.bindings.length === 0)).toBe(true);
    expect(await madeWithStamp(stamp)).toBe(0);
    return r;
  }

  it('Manager and Helper tokens swapped: refused before any subscription or write', async () => {
    const r = await refusedBeforeWriting([subscriber(null), subscriber(cast.homeMember), subscriber(cast.manager)], 'SYNTHETIC-swap',
      /^FAIL {2}the Manager token holds member of home_building; expected member of stay_eden_ops only/);
    expect(r.lines.join('\n')).not.toContain(cast.manager.id);
  });

  it('the Manager token given twice (no Helper tested): refused', async () => {
    await refusedBeforeWriting([subscriber(null), subscriber(cast.manager), subscriber(cast.manager)], 'SYNTHETIC-dup',
      /^FAIL {2}the Helper token holds member of stay_eden_ops; expected member of home_building only/);
  });

  it('Owner A\'s token given as the Helper: refused', async () => {
    await refusedBeforeWriting([subscriber(null), subscriber(cast.manager), subscriber(cast.owner)], 'SYNTHETIC-owner',
      /^FAIL {2}the Helper token holds owner of home_building and owner of stay_eden_ops/);
  });

  it('a signed-in token in the signed-out slot: refused', async () => {
    await refusedBeforeWriting([subscriber(cast.manager), subscriber(cast.manager), subscriber(cast.homeMember)],
      'SYNTHETIC-anon', /^FAIL {2}the signed-out client token holds member of stay_eden_ops; expected no workspace only/);
  });

  it('the script refuses the same token given twice before connecting to anything', () => {
    const tok = 'SYNTHETICa.SYNTHETICb.SYNTHETICc';
    const res = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'realtime-check.mjs')], {
      input: `https://aaaaaaaaaaaaaaaaaaaa.supabase.co\nsb_publishable_SYNTHETIC\n${tok}\n${tok}\n`, encoding: 'utf8',
    });
    const out = `${res.stdout}${res.stderr}`;
    expect(out).toContain('Refused: the token for the Manager is one already given.');
    expect(out).not.toContain(tok);
    expect(res.status).toBe(2);
  });

  it('the right identities pass the check and say so', async () => {
    const r = await run(three());
    expect(r.lines[0]).toBe('PASS  subscribers are who they stand for: signed-out client (no workspace), Manager (member of stay_eden_ops), Helper (member of home_building)');
  });
});

describe('realtime:check needs every Postgres subscription ready before it writes (review round 5, Blocker)', () => {
  const lineFor = (r, name) => r.lines.find((l) => l.includes(`${name}:`));

  /** FAIL, with nothing written, and the reason on every subscriber's line. */
  async function failsBeforeWriting(subs, stamp, reason) {
    const r = await run(subs, { stamp });
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe('realtime:check FAILED');
    expect(r.lines).toContain('FAIL  not every Postgres subscription was active or refused before the changes: nothing was written');
    expect(r.lines.some((l) => l.startsWith('PASS  synthetic changes made'))).toBe(false);
    expect(await madeWithStamp(stamp)).toBe(0);
    for (const n of NAMES) expect(lineFor(r, n)).toMatch(/^FAIL/);
    if (reason) for (const n of NAMES) expect(lineFor(r, n)).toContain(reason);
    return r;
  }

  it('every Postgres subscription opens with postgres_changes_options.wait; the control channel without', async () => {
    const subs = three();
    const r = await run(subs);
    expect(r.ok).toBe(true);
    for (const s of subs) {
      const pgChannels = s.opened.filter((c) => !c.isControl);
      expect(pgChannels).toHaveLength(N);
      for (const c of pgChannels) expect(c.opts?.config?.postgres_changes_options?.wait).toBe(true);
      const control = s.opened.filter((c) => c.isControl);
      expect(control).toHaveLength(1);
      expect(control[0].opts.config.postgres_changes_options).toBeUndefined();
    }
  });

  it('the reviewer\'s case: 33 joins SUBSCRIBED, broadcasts echo, Postgres never confirms: FAIL before any write, "pending"', async () => {
    const r = await failsBeforeWriting(three({ pg: 'none' }), 'SYNTHETIC-unconfirmed',
      `${N} subscriptions joined but never confirmed by Postgres`);
    for (const n of NAMES) expect(lineFor(r, n)).toContain(`${N} channels: ${N} pending`);
  });

  it('the reviewer\'s second case: 33 service errors after the join are not denials: FAIL before any write', async () => {
    const r = await failsBeforeWriting(three({ pg: 'error' }), 'SYNTHETIC-service',
      `${N} subscriptions with a service error`);
    for (const n of NAMES) expect(lineFor(r, n)).toContain(`${N} service error (error after join)`);
  });

  it('a retryable service error that later succeeds still fails the run: the stream was not ready when asked', async () => {
    await failsBeforeWriting(three({ pg: 'retry' }), 'SYNTHETIC-retry', `${N} subscriptions with a service error`);
  });

  it('the server\'s wait running out (PostgresChangesSubscribeTimeout): FAIL before any write', async () => {
    const r = await failsBeforeWriting(three({ status: 'WAIT_TIMEOUT' }), 'SYNTHETIC-waitout', `${N} subscriptions with a service error`);
    for (const n of NAMES) expect(lineFor(r, n)).toContain(`${N} service error (PostgresChangesSubscribeTimeout)`);
  });

  it('an exception subscribing (UnableToSubscribeToPostgres): FAIL before any write', async () => {
    await failsBeforeWriting(three({ status: 'SERVICE' }), 'SYNTHETIC-exception', `${N} subscriptions with a service error`);
  });

  it('a refusal the check does not expect (Unauthorized) is not a pass: FAIL before any write', async () => {
    await failsBeforeWriting(three({ status: 'UNAUTHORIZED' }), 'SYNTHETIC-unauth', `${N} subscriptions with a service error`);
  });

  it('joins that time out also stop the run before any write', async () => {
    await failsBeforeWriting(three({ status: 'TIMED_OUT', control: 'SUBSCRIBED' }), 'SYNTHETIC-joinout',
      `${N} subscriptions not answered by the server`);
  });

  it('one subscriber unconfirmed, the others ready: nothing is written, only that one FAILs', async () => {
    const subs = [subscriber(null), subscriber(cast.manager, { pg: 'none' }), subscriber(cast.homeMember)];
    const r = await run(subs, { stamp: 'SYNTHETIC-one-pending' });
    expect(r.ok).toBe(false);
    expect(await madeWithStamp('SYNTHETIC-one-pending')).toBe(0);
    expect(lineFor(r, 'Manager')).toMatch(/^FAIL .*pending/);
    expect(lineFor(r, 'Helper')).toMatch(/^PASS/);
    expect(lineFor(r, 'signed-out client')).toMatch(/^PASS/);
  });

  it('a mix of active and expectedly refused subscriptions passes', async () => {
    // A server that confirms some streams and refuses the rest as not enabled.
    const subs = [subscriber(null, { status: 'REFUSED' }), subscriber(cast.manager), subscriber(cast.homeMember, { status: 'REFUSED' })];
    const r = await run(subs);
    expect(r.ok).toBe(true);
    expect(lineFor(r, 'Manager')).toContain(`${N} active`);
    expect(lineFor(r, 'Helper')).toContain(`${N} refused (RealtimeDisabledForConfiguration)`);
  });

  it('an active stream that reports a service error while listening: FAIL, dropped', async () => {
    const r = await run(three({ pgOnChanges: 'error' }));
    expect(r.ok).toBe(false);
    for (const n of NAMES) expect(lineFor(r, n)).toContain(`${N} subscriptions dropped while listening`);
  });

  it('the report names refusal codes only, never the server\'s message', async () => {
    const r = await run(three({ pg: 'error' }), { stamp: 'SYNTHETIC-quiet' });
    const out = r.lines.join('\n');
    expect(out).not.toContain('Unable to subscribe');
    expect(out).not.toContain('SYNTHETIC)');
  });
});
