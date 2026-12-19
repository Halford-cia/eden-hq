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
//   - every subscription answered by the server: joined, or refused with the
//     server's own reason. A timeout, silence, a closed channel or a
//     transport error is unexplained and fails (round 4, Blocker 2);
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
 * Open one channel and follow its status for the whole run. Resolves once
 * the join is answered (or not, after joinMs) with a record whose `state` is
 * the join outcome; `dropped` turns true if the channel later reports
 * anything but a further server refusal, before our own clean-up.
 */
function follow(client, topic, { bind, joinMs, setTimer, options }) {
  return new Promise((resolve) => {
    const record = { state: null, dropped: false, closing: false, channel: null };
    const settle = (state) => {
      if (record.state !== null) return;
      record.state = state;
      resolve(record);
    };
    const channel = options ? client.channel(topic, options) : client.channel(topic);
    record.channel = channel;
    bind(channel, record);
    channel.subscribe((status, err) => {
      if (record.closing) return; // removeAllChannels at the end of the run
      if (record.state === null || record.state === 'no answer') {
        if (record.state === 'no answer') { record.dropped = true; return; }
        if (status === 'SUBSCRIBED') settle('subscribed');
        else if (status === 'CHANNEL_ERROR') settle(isServerDenial(err) ? 'denied' : 'transport error');
        else if (status === 'CLOSED') settle('closed');
        else if (status === 'TIMED_OUT') settle('timed out');
        return;
      }
      if (status === 'SUBSCRIBED' && record.state === 'subscribed') return;
      if (status === 'CHANNEL_ERROR' && record.state === 'denied' && isServerDenial(err)) return;
      record.dropped = true;
    });
    setTimer(() => settle('no answer'), joinMs);
  });
}

/** Subscribe one client to every subscription, plus its control channel. */
async function subscribeAll(client, name, stamp, onDelivery, { joinMs, setTimer }) {
  const subs = subscriptionsFor().map(({ label, filter }) =>
    follow(client, `eden-realtime-check-${name}-${label}`, {
      joinMs,
      setTimer,
      bind: (channel, record) => {
        channel.on('postgres_changes', filter, () => onDelivery(label));
        // Realtime reports a postgres_changes subscription it cannot serve as
        // a system message after the join: that is the server's own refusal.
        channel.on('system', {}, (msg) => {
          if (msg && msg.extension === 'postgres_changes' && msg.status === 'error' && record.state === 'subscribed') {
            record.state = 'denied';
          }
        });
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
  clients, stamp, listenMs = 15000, joinMs = 15000, probeMs = 5000, probeEveryMs = 5000,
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
    subs[s.name] = await subscribeAll(s.client, s.name, stamp, () => { deliveries[s.name] += 1; }, { joinMs, setTimer });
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

  // Before the changes: every connection must echo.
  await probeAll();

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
  let ok = true;
  for (const s of clients.subscribers) {
    const sub = subs[s.name];
    const tally = {};
    let dropped = 0;
    let unexplained = 0;
    for (const { record } of sub.channels) {
      tally[record.state] = (tally[record.state] || 0) + 1;
      if (record.dropped) dropped += 1;
      if (record.state !== 'subscribed' && record.state !== 'denied') unexplained += 1;
    }
    const summary = Object.entries(tally).map(([k, n]) => `${n} ${k}`).join(', ');
    const n = deliveries[s.name];
    const why = [];
    if (n) why.push(`${plural(n, 'change')} delivered`);
    if (unexplained) why.push(`${plural(unexplained, 'subscription')} not answered by the server`);
    if (dropped) why.push(`${plural(dropped, 'subscription')} dropped while listening`);
    if (sub.control.state !== 'subscribed') why.push(`control channel ${sub.control.state}`);
    else if (sub.control.dropped) why.push('control channel dropped while listening');
    if (echoed[s.name] !== probes) why.push(`connection echoed ${echoed[s.name]} of ${probes} probes`);
    if (why.length) ok = false;
    lines.push(`${why.length ? 'FAIL' : 'PASS'}  ${s.name}: ${plural(n, 'change')} delivered (${sub.channels.length} channels: ${summary}; connection echoed ${echoed[s.name]} of ${probes} probes)${why.length ? ` · ${why.join('; ')}` : ''}`);
  }
  lines.push(ok ? 'realtime:check PASSED' : 'realtime:check FAILED');
  return { ok, lines, deliveries, changes };
}
