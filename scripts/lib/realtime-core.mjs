// The hosted Realtime acceptance check (docs/SPEC.md, Stage 1 acceptance,
// "Realtime"; review round 3, P1-5; round 4, Blocker 2 and Fix 2). Three
// subscribers (a signed-out client, the manager and a same-workspace member)
// subscribe to Postgres changes on every Eden table; Owner A then makes a
// synthetic change in each workspace. It reports subscriber names, channel
// states and counts only: never a token, a row, a name or an id.
//
// Zero deliveries proves nothing unless each subscriber could have received
// one, so PASS needs, for every subscriber:
//   - its memberships read back as the role it stands for, before anything is
//     subscribed or written (the Manager in Stay Eden only, the Helper in Home
//     only, the signed-out client in nothing), so a duplicate or swapped
//     token fails (round 4, Fix 2);
//   - every Postgres-changes subscription, before anything is written,
//     either active (opened with postgres_changes_options.wait, joined, and
//     confirmed by the server's "Subscribed to PostgreSQL") or refused as
//     not enabled for Realtime (EXPECTED_REFUSALS). A pending stream, the
//     server's wait running out, any other refusal or service error, a
//     timeout, silence, a closed channel or a transport error fails, and
//     nothing is written (round 4, Blocker 2; round 5, Blocker): a working
//     broadcast socket must not stand in for a change stream;
//   - no subscription dropped while the changes are made and listened for;
//   - a control channel on the same connection that echoes a broadcast back
//     before the changes, every few seconds while listening and at the end,
//     so the connection is shown working through the whole observation;
//   - zero deliveries.
//
// Pure: the supabase-js clients are passed in, so the logic is tested
// locally (tests/scripts/realtime.test.mjs); scripts/realtime-check.mjs runs
// it against the hosted project.

/** Every Eden table (schema, table), and each Eden schema as a whole. */
export const EDEN_TABLES = [
  ['eden', 'workspaces'],
  ['eden', 'workspace_members'],
  ['eden', 'outside_contacts'],
  ['eden', 'projects'],
  ['eden', 'tasks'],
  ['eden', 'task_updates'],
  ['eden', 'task_budgets'],
  ['eden_private', 'access_gate'],
];
export const EDEN_SCHEMAS = ['eden', 'eden_private', 'eden_api'];

/**
 * What each subscriber must hold, read back through my_workspaces before
 * anything is subscribed or written (round 4, Fix 2): workspace kind → role.
 */
export const SUBSCRIBER_ROLES = {
  'signed-out client': {},
  Manager: { stay_eden_ops: 'member' },
  Helper: { home_building: 'member' },
};

/** The subscriptions each subscriber opens: one channel per table and per schema. */
export function subscriptionsFor() {
  return [
    ...EDEN_TABLES.map(([schema, table]) => ({ label: `${schema}.${table}`, filter: { event: '*', schema, table } })),
    ...EDEN_SCHEMAS.map((schema) => ({ label: `${schema}.*`, filter: { event: '*', schema } })),
  ];
}

const KIND_FOR = { home_building: 'task', stay_eden_ops: 'maintenance' };

async function rpc(client, name, args) {
  const { data, error } = await client.schema('eden_api').rpc(name, args);
  if (error) throw new Error(`${name} was refused (${error.code || 'error'})`);
  return data;
}

/**
 * True only for a channel error that carries the server's own refusal.
 * realtime-js (RealtimeChannel.subscribe) builds that one from the join
 * reply, keeping the reply payload, a plain object, as its cause. Transport
 * failures (normalizeChannelError) read "socket closed: …" or "channel
 * error: …" and carry an Event, a close code or nothing; a bindings mismatch
 * is not a refusal either.
 */
export function isServerDenial(err) {
  if (!(err instanceof Error)) return false;
  const m = String(err.message || '');
  if (!m || m === 'error') return false;
  if (/^(socket closed\b|channel error\b|mismatch between server and client bindings)/i.test(m)) return false;
  const cause = err.cause;
  return !!cause && typeof cause === 'object' && Object.getPrototypeOf(cause) === Object.prototype
    && typeof cause.code !== 'number' && Object.keys(cause).length > 0;
}

/**
 * The only refusal a Postgres-changes subscription may get and still count:
 * the table or schema is not enabled for Realtime (no Eden table is in the
 * publication). With postgres_changes_options.wait the server retries a
 * failed subscribe until its wait runs out, so this code at the join can
 * only be its permanent kind, invalid params (realtime ErrorCatalog and
 * PostgresChangesErrors: :postgres_subscribe_invalid_params, never retried).
 * Every other refusal (PostgresChangesSubscribeTimeout,
 * UnableToSubscribeToPostgres, Unauthorized, an uncoded reply) is a service
 * error and fails the run (round 5, Blocker).
 */
export const EXPECTED_REFUSALS = ['RealtimeDisabledForConfiguration'];

/** How long the server may hold each join while Postgres subscribes (ms; it clamps to its own maximum, 20 s by default). */
export const POSTGRES_WAIT_MS = 15000;

/**
 * The code of a server reply: "Code: message" (realtime JoinErrors.reply),
 * the part before the first colon. Only the code is ever reported, never the
 * message. Uncoded replies read 'uncoded'.
 */
export function refusalCode(text) {
  const m = /^([A-Za-z][A-Za-z0-9_]*):/.exec(String(text || ''));
  return m ? m[1] : 'uncoded';
}

/** States that let a channel count; everything else fails the run. */
const READY = { postgres: ['active', 'refused'], control: ['subscribed'] };

/**
 * Open one channel and follow its status for the whole run. Resolves once
 * the channel is settled (or not, after joinMs) with a record whose `state`
 * is the outcome:
 *   - a Postgres-changes channel (opened with postgres_changes_options.wait)
 *     is 'active' only once the join is SUBSCRIBED *and* the server has said
 *     "Subscribed to PostgreSQL" (the postgres_changes system message, status
 *     ok); 'refused' for an expected refusal (EXPECTED_REFUSALS); 'service
 *     error' for any other server refusal or a postgres_changes system error
 *     before it was active; 'pending' if it joined but Postgres never
 *     confirmed within joinMs (round 5, Blocker);
 *   - the control channel is 'subscribed' or 'denied';
 *   - either may be 'timed out', 'closed', 'transport error' or 'no answer'.
 * `code` holds the server's refusal code. `dropped` turns true if a settled
 * channel later reports anything but a repeat of its outcome, before our
 * own clean-up.
 */
function follow(client, topic, { bind, joinMs, setTimer, options, postgres }) {
  return new Promise((resolve) => {
    const record = {
      state: null, code: null, joined: false, pgConfirmed: false, dropped: false, closing: false, channel: null,
    };
    let settled = false;
    const settle = (state, code = null) => {
      if (settled) return;
      settled = true;
      record.state = state;
      record.code = code;
      resolve(record);
    };
    const channel = options ? client.channel(topic, options) : client.channel(topic);
    record.channel = channel;
    bind(channel, record);
    if (postgres) {
      // The server pushes this after the join: ok once the Postgres
      // subscription is active, error on a service failure (which it may
      // retry). Only a confirmed stream counts; an error before that is a
      // service error, after it the stream dropped.
      channel.on('system', {}, (msg) => {
        if (record.closing || !msg || msg.extension !== 'postgres_changes') return;
        if (msg.status === 'ok') {
          if (settled) return;
          record.pgConfirmed = true;
          if (record.joined) settle('active');
          return;
        }
        // Its message is free text with no code: report only where it came from.
        if (!settled) settle('service error', 'error after join');
        else if (record.state === 'active') record.dropped = true;
      });
    }
    channel.subscribe((status, err) => {
      if (record.closing) return; // removeAllChannels at the end of the run
      if (!settled) {
        if (status === 'SUBSCRIBED') {
          record.joined = true;
          if (!postgres) settle('subscribed');
          else if (record.pgConfirmed) settle('active');
        } else if (status === 'CHANNEL_ERROR') {
          if (!isServerDenial(err)) settle('transport error');
          else if (!postgres) settle('denied', refusalCode(err.message));
          else {
            const code = refusalCode(err.message);
            settle(EXPECTED_REFUSALS.includes(code) ? 'refused' : 'service error', code);
          }
        } else if (status === 'CLOSED') settle('closed');
        else if (status === 'TIMED_OUT') settle('timed out');
        return;
      }
      if (status === 'SUBSCRIBED' && (record.state === 'subscribed' || record.state === 'active')) return;
      // A refused channel is rejoined by the client and refused again.
      if (status === 'CHANNEL_ERROR' && (record.state === 'refused' || record.state === 'denied')
        && isServerDenial(err) && refusalCode(err.message) === record.code) return;
      record.dropped = true;
    });
    setTimer(() => settle(record.joined ? 'pending' : 'no answer'), joinMs);
  });
}

/** Subscribe one client to every subscription, plus its control channel. */
async function subscribeAll(client, name, stamp, onDelivery, { joinMs, pgWaitMs, setTimer }) {
  const subs = subscriptionsFor().map(({ label, filter }) =>
    follow(client, `eden-realtime-check-${name}-${label}`, {
      joinMs,
      setTimer,
      postgres: true,
      // Hold SUBSCRIBED until the server confirms the Postgres subscription,
      // or refuse the join with its reason (realtime-js RealtimeChannel).
      options: { config: { postgres_changes_options: { wait: true, timeout: pgWaitMs } } },
      bind: (channel) => {
        channel.on('postgres_changes', filter, () => onDelivery(label));
      },
    }).then((record) => ({ label, record })));

  const echoes = new Map();
  const control = follow(client, `eden-realtime-check-control-${name}-${stamp}`, {
    joinMs,
    setTimer,
    options: { config: { broadcast: { self: true } } },
    bind: (channel) => {
      channel.on('broadcast', { event: 'probe' }, (msg) => {
        const finish = echoes.get(msg?.payload?.nonce);
        if (finish) finish(true);
      });
    },
  });
  const [channels, ctl] = await Promise.all([Promise.all(subs), control]);
  return { channels, control: ctl, echoes };
}

/** One broadcast on the control channel: true only if this connection echoes it back. */
function probe(sub, n, { probeMs, setTimer }) {
  if (sub.control.state !== 'subscribed') return Promise.resolve(false);
  const nonce = `probe-${n}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sub.echoes.delete(nonce);
      resolve(ok);
    };
    sub.echoes.set(nonce, finish);
    setTimer(() => finish(false), probeMs);
    Promise.resolve()
      .then(() => sub.control.channel.send({ type: 'broadcast', event: 'probe', payload: { nonce } }))
      .catch(() => finish(false));
  });
}

async function readRoles(client) {
  const rows = await rpc(client, 'my_workspaces', {});
  const held = {};
  for (const w of rows || []) held[w.kind] = w.role;
  return held;
}

function sameRoles(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

function describeRoles(roles) {
  const parts = Object.keys(roles).sort().map((k) => `${roles[k]} of ${k}`);
  return parts.length ? parts.join(' and ') : 'no workspace';
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * clients: { owner, subscribers: [{ name, client }] }, supabase-js clients;
 * each name is a key of SUBSCRIBER_ROLES.
 * Returns { ok, lines, deliveries, changes }; `lines` is the printable report.
 */
export async function runRealtimeCheck({
  clients, stamp, listenMs = 15000, pgWaitMs = POSTGRES_WAIT_MS, joinMs = POSTGRES_WAIT_MS + 15000,
  probeMs = 5000, probeEveryMs = 5000,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  setTimer = (fn, ms) => setTimeout(fn, ms),
}) {
  const lines = [];
  const fail = (why) => {
    lines.push(`FAIL  ${why}`, 'realtime:check FAILED');
    return { ok: false, lines };
  };

  // 1. Owner A's synthetic projects, one per workspace (SETUP.md 9.6).
  let targets;
  try {
    const workspaces = await rpc(clients.owner, 'my_workspaces', {});
    targets = [];
    for (const kind of ['home_building', 'stay_eden_ops']) {
      const ws = workspaces.find((w) => w.kind === kind);
      if (!ws || ws.role !== 'owner') return fail(`the changes token is not an owner of ${kind}`);
      const projects = await rpc(clients.owner, 'list_projects', { p_workspace_id: ws.workspace_id });
      const p = projects.find((x) => typeof x.name === 'string' && x.name.startsWith('SYNTHETIC') && !x.archived);
      if (!p) return fail(`no SYNTHETIC project or property in ${kind} (SETUP.md 9.6)`);
      targets.push({ kind, projectId: p.id });
    }
  } catch (e) {
    return fail(`Owner A could not read the workspaces: ${e.message}`);
  }

  // 2. Each subscriber is who it stands for, before anything is subscribed
  // or written (round 4, Fix 2). Memberships are the server's answer for the
  // token, not the prompt's label.
  for (const s of clients.subscribers) {
    const expected = SUBSCRIBER_ROLES[s.name];
    if (!expected) return fail(`unknown subscriber ${s.name}`);
    let held;
    try {
      held = await readRoles(s.client);
    } catch (e) {
      // A signed-out caller is refused outright: it holds nothing.
      if (s.name !== 'signed-out client') return fail(`the ${s.name} token could not read its memberships: ${e.message}`);
      held = {};
    }
    if (!sameRoles(held, expected)) {
      return fail(`the ${s.name} token holds ${describeRoles(held)}; expected ${describeRoles(expected)} only (SETUP.md 9.8)`);
    }
  }
  lines.push(`PASS  subscribers are who they stand for: ${clients.subscribers
    .map((s) => `${s.name} (${describeRoles(SUBSCRIBER_ROLES[s.name])})`).join(', ')}`);

  // 3. Every subscriber on every Eden table and schema, and its control channel.
  const deliveries = Object.fromEntries(clients.subscribers.map((s) => [s.name, 0]));
  const echoed = Object.fromEntries(clients.subscribers.map((s) => [s.name, 0]));
  const subs = {};
  await Promise.all(clients.subscribers.map(async (s) => {
    subs[s.name] = await subscribeAll(s.client, s.name, stamp, () => { deliveries[s.name] += 1; }, { joinMs, pgWaitMs, setTimer });
  }));
  let probes = 0;
  const probeAll = async () => {
    probes += 1;
    const n = probes;
    await Promise.all(clients.subscribers.map(async (s) => {
      if (await probe(subs[s.name], n, { probeMs, setTimer })) echoed[s.name] += 1;
    }));
  };
  const removeAll = async () => {
    for (const s of clients.subscribers) {
      const sub = subs[s.name];
      for (const r of [...sub.channels.map((c) => c.record), sub.control]) r.closing = true;
      await s.client.removeAllChannels?.();
    }
  };

  // One line per subscriber: states and counts only, never a server message.
  const report = (s) => {
    const sub = subs[s.name];
    const tally = {};
    const codes = {};
    let dropped = 0;
    const bad = { unanswered: 0, pending: 0, service: 0 };
    for (const { record } of sub.channels) {
      tally[record.state] = (tally[record.state] || 0) + 1;
      if (record.code) (codes[record.state] ||= new Set()).add(record.code);
      if (record.dropped) dropped += 1;
      if (record.state === 'pending') bad.pending += 1;
      else if (record.state === 'service error') bad.service += 1;
      else if (!READY.postgres.includes(record.state)) bad.unanswered += 1;
    }
    const summary = Object.entries(tally)
      .map(([k, n]) => `${n} ${k}${codes[k] ? ` (${[...codes[k]].sort().join(', ')})` : ''}`).join(', ');
    const n = deliveries[s.name];
    const why = [];
    if (n) why.push(`${plural(n, 'change')} delivered`);
    if (bad.unanswered) why.push(`${plural(bad.unanswered, 'subscription')} not answered by the server`);
    if (bad.pending) why.push(`${plural(bad.pending, 'subscription')} joined but never confirmed by Postgres`);
    if (bad.service) why.push(`${plural(bad.service, 'subscription')} with a service error`);
    if (dropped) why.push(`${plural(dropped, 'subscription')} dropped while listening`);
    if (!READY.control.includes(sub.control.state)) why.push(`control channel ${sub.control.state}`);
    else if (sub.control.dropped) why.push('control channel dropped while listening');
    if (echoed[s.name] !== probes) why.push(`connection echoed ${echoed[s.name]} of ${probes} probes`);
    const line = `${why.length ? 'FAIL' : 'PASS'}  ${s.name}: ${plural(n, 'change')} delivered (${sub.channels.length} channels: ${summary}; connection echoed ${echoed[s.name]} of ${probes} probes)${why.length ? ` · ${why.join('; ')}` : ''}`;
    return { ok: !why.length, line };
  };

  // Before the changes (round 5, Blocker): every Postgres subscription is
  // active (confirmed by the server) or refused as expected, every control
  // channel joined and every connection echoes. A pending stream, a timeout
  // or a service error stops the run here, before anything is written: a
  // working broadcast socket must not stand in for a change stream that
  // never started.
  await probeAll();
  const before = clients.subscribers.map(report);
  if (before.some((r) => !r.ok)) {
    await removeAll();
    lines.push(...before.map((r) => r.line),
      'FAIL  not every Postgres subscription was active or refused before the changes: nothing was written',
      'realtime:check FAILED');
    return { ok: false, lines, deliveries, changes: [] };
  }

  // 4. One synthetic change set per workspace, then cleaned up (archived).
  const changes = [];
  try {
    for (const t of targets) {
      const [task] = await rpc(clients.owner, 'create_task', {
        p_project_id: t.projectId, p_kind: KIND_FOR[t.kind], p_title: `SYNTHETIC realtime check ${stamp}`,
      });
      await rpc(clients.owner, 'add_update', { p_task_id: task.id, p_body: `SYNTHETIC realtime check ${stamp}` });
      const [moved] = await rpc(clients.owner, 'set_task_status', {
        p_task_id: task.id, p_expected_version: task.version, p_status: 'done',
      });
      await rpc(clients.owner, 'set_task_archived', {
        p_task_id: task.id, p_expected_version: moved.version, p_archived: true,
      });
      changes.push(t.kind);
    }
  } catch (e) {
    await removeAll();
    return fail(`the synthetic changes were not all made (${changes.length} of ${targets.length} workspaces): ${e.message}`);
  }

  // 5. Listen, probing every connection along the way and at the end.
  const steps = Math.max(1, Math.ceil(listenMs / probeEveryMs));
  for (let i = 0; i < steps; i += 1) {
    await wait(Math.min(probeEveryMs, listenMs - i * probeEveryMs));
    await probeAll();
  }
  await removeAll();

  // 6. Report states and counts only.
  lines.push(`PASS  synthetic changes made in ${changes.join(' and ')} (created, updated, moved to Done, archived)`);
  const after = clients.subscribers.map(report);
  const ok = after.every((r) => r.ok);
  lines.push(...after.map((r) => r.line));
  lines.push(ok ? 'realtime:check PASSED' : 'realtime:check FAILED');
  return { ok, lines, deliveries, changes };
}
