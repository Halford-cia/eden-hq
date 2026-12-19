// @vitest-environment happy-dom
//
// Screen behaviour from the Stage 1 review, round 7 (457r7), P1: Reapply
// after a conflict must never turn a date the browser cannot read into a
// removal of the saved date. Real UI and api.js against the migrations in
// local Postgres. SYNTHETIC data only.
//
// happy-dom does not model a date field's bad input. Chromium, for a typed
// 02/30/2027, reports validity.badInput true and value ''. badDate() puts a
// field into exactly that state. No headless browser runs in this account;
// the reviewer's Chromium run is the real-browser check.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { freshDb, seedCast, asUser, rpc } from '../db/harness.mjs';
import { createApi } from '../../src/api.js';
import { createApp } from '../../src/app.js';
import { fakeSupabase, fakeAuth, fakeBreakpoint, settle, byText } from './fake-supabase.mjs';

let db;
let cast;
let bp;

beforeAll(async () => {
  db = await freshDb();
  cast = await seedCast(db);
});

beforeEach(() => {
  window.scrollTo = () => {};
  bp = fakeBreakpoint(window, { wide: false });
});
afterEach(() => {
  bp.restore();
});

function mount(user, { path = '/' } = {}) {
  document.body.replaceChildren();
  const root = document.createElement('div');
  document.body.append(root);
  window.history.replaceState({}, '', path);
  const auth = fakeAuth(user);
  const client = fakeSupabase(db, () => auth.user);
  const app = createApp({ root, api: createApi(client), auth, win: window, download: () => {} });
  return { root, app, auth, client };
}

async function go(m, path) {
  await m.app.ctx.navigate(path);
  await settle();
}

function setValue(el, value) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function fieldByLabel(root, label) {
  const l = [...root.querySelectorAll('label')].find((x) => x.textContent.trim() === label);
  if (!l) throw new Error(`no field labelled ${label}`);
  return root.querySelector(`#${CSS.escape(l.getAttribute('for'))}`);
}

/** The state Chromium leaves a date field in after a typed 02/30/2027. */
function badDate(el) {
  el.value = '';
  Object.defineProperty(el, 'validity', {
    configurable: true,
    get: () => ({ badInput: true, valid: false }),
  });
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** The person fixes the typo: the field is readable again. */
function goodDate(el, value) {
  delete el.validity;
  setValue(el, value);
}

const taskForm = (m) => m.root.querySelector('form.task-form');

async function conflicted(name, { ws = cast.ws.home_building, kind = 'task', dates = {} } = {}) {
  const [p] = await asUser(db, cast.owner.id, (tx) =>
    rpc(tx, 'create_project', { p_workspace_id: ws, p_name: `SYNTHETIC ${name} build` }));
  const [t0] = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'create_task', {
    p_project_id: p.id, p_kind: kind, p_title: `SYNTHETIC ${name}`,
    p_start_on: '2027-01-10', p_due_on: '2027-01-30', ...dates,
  }));
  const m = mount(cast.owners[0]);
  await go(m, `/p/${p.id}?task=${t0.id}`);
  // The other tab saves first.
  await asUser(db, cast.owners[1].id, (tx) => rpc(tx, 'update_task', {
    p_task_id: t0.id, p_expected_version: t0.version, p_changes: { title: `SYNTHETIC ${name} (other tab)` },
  }));
  setValue(fieldByLabel(taskForm(m), 'Description'), 'SYNTHETIC Mine');
  byText(taskForm(m), 'button', 'Save').click();
  await settle();
  expect(taskForm(m).textContent).toContain('Someone else saved this task while you were editing');
  const get = async () => (await asUser(db, cast.owner.id, (tx) => rpc(tx, 'get_task', { p_task_id: t0.id })))[0];
  return { m, t0, get };
}

describe('Reapply refuses a date the browser cannot read (review round 7, P1)', () => {
  it('Due typed as February 30: no request, no new version, the saved deadline stays; the correction then saves', async () => {
    const { m, get } = await conflicted('Due typo');
    const due = fieldByLabel(taskForm(m), 'Due');
    badDate(due);
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Due is not a real date');
    expect(document.activeElement).toBe(due);
    // The conflict choices and the draft stay.
    expect(byText(taskForm(m), 'button', 'Reapply my changes')).toBeTruthy();
    expect(byText(taskForm(m), 'button', 'Reload (discard mine)')).toBeTruthy();
    expect(fieldByLabel(taskForm(m), 'Description').value).toBe('SYNTHETIC Mine');
    let t = await get();
    expect(t.version).toBe(2);
    expect(t.due_on).toBe('2027-01-30');

    goodDate(due, '2027-02-28');
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    t = await get();
    expect(t.version).toBe(3);
    expect(t.due_on).toBe('2027-02-28');
    expect(t.description).toBe('SYNTHETIC Mine');
    expect(t.title).toBe('SYNTHETIC Due typo (other tab)');
  });

  it('Start typed as a date that does not exist is refused the same way', async () => {
    const { m, get } = await conflicted('Start typo');
    const start = fieldByLabel(taskForm(m), 'Start');
    badDate(start);
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Start is not a real date');
    const t = await get();
    expect(t.version).toBe(2);
    expect(t.start_on).toBe('2027-01-10');
  });

  it('Follow up (operations) typed as a date that does not exist is refused the same way', async () => {
    const { m, get } = await conflicted('Follow typo', {
      ws: cast.ws.stay_eden_ops, kind: 'follow_up', dates: { p_follow_up_on: '2027-01-20' },
    });
    const followUp = fieldByLabel(taskForm(m), 'Follow up');
    badDate(followUp);
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Follow up is not a real date');
    const t = await get();
    expect(t.version).toBe(2);
    expect(t.follow_up_on).toBe('2027-01-20');
  });

  it('a deliberate clear of Due still removes the date', async () => {
    const { m, get } = await conflicted('Due clear');
    setValue(fieldByLabel(taskForm(m), 'Due'), '');
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    const t = await get();
    expect(t.version).toBe(3);
    expect(t.due_on).toBe(null);
    expect(t.description).toBe('SYNTHETIC Mine');
  });

  it('Save refuses the same unreadable date and sends nothing', async () => {
    const [p] = await asUser(db, cast.owner.id, (tx) =>
      rpc(tx, 'create_project', { p_workspace_id: cast.ws.home_building, p_name: 'SYNTHETIC Save typo build' }));
    const [t0] = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'create_task', {
      p_project_id: p.id, p_kind: 'task', p_title: 'SYNTHETIC Save typo', p_due_on: '2027-01-30',
    }));
    const m = mount(cast.owner);
    await go(m, `/p/${p.id}?task=${t0.id}`);
    badDate(fieldByLabel(taskForm(m), 'Due'));
    m.client.calls.length = 0;
    // A browser blocks this submit natively; the form checks it too.
    taskForm(m).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Due is not a real date');
    const [t] = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'get_task', { p_task_id: t0.id }));
    expect(t.version).toBe(1);
    expect(t.due_on).toBe('2027-01-30');
  });
});
