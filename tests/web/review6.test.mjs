// @vitest-environment happy-dom
//
// Screen behaviour from the Stage 1 review, round 6 (457r6), Fixes 2 and 3:
// the task form's new-assignee name and its conflict Reapply. Real UI and
// api.js against the migrations in local Postgres. SYNTHETIC data only.
//
// happy-dom has no implicit form submission, so pressEnter() models it: a
// browser submits a text field's form on Enter unless the keydown was
// cancelled (HTML "implicit submission"). No headless browser runs in this
// account; the reviewer's Chromium run is the real-browser check.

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

/** Enter in a text field, as a browser handles it (see the header). */
function pressEnter(input) {
  const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  input.dispatchEvent(ev);
  if (!ev.defaultPrevented) {
    input.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }
}

async function project(name) {
  const [p] = await asUser(db, cast.owner.id, (tx) =>
    rpc(tx, 'create_project', { p_workspace_id: cast.ws.home_building, p_name: name }));
  return p;
}

async function tasksOf(projectId) {
  return asUser(db, cast.owner.id, (tx) => rpc(tx, 'list_tasks', {
    p_project_id: projectId, p_filters: {}, p_after: null, p_page_size: 50,
  }));
}

async function contactsNamed(name) {
  const rows = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'list_contacts', {
    p_workspace_id: cast.ws.home_building, p_archived: false, p_after: null, p_page_size: 200,
  }));
  return rows.filter((c) => c.display_name === name);
}

const panel = (m) => m.root.querySelector('.task-panel');
const taskForm = (m) => m.root.querySelector('form.task-form');
const adder = (m) => m.root.querySelector('.panel.inline');

describe('a new assignee\'s name in the task form (review round 6, Fix 2)', () => {
  it('Enter in Name adds the name and saves no task; the main button then saves it with that assignee', async () => {
    const p = await project('SYNTHETIC Enter build');
    const m = mount(cast.owner);
    await go(m, `/p/${p.id}?task=new`);
    setValue(fieldByLabel(taskForm(m), 'Task'), 'SYNTHETIC Hang gutters');
    const assignee = fieldByLabel(taskForm(m), 'Assignee');
    setValue(assignee, '__new');
    const name = fieldByLabel(adder(m), 'Name');
    setValue(name, 'SYNTHETIC Gutter company');
    m.client.calls.length = 0;
    pressEnter(name);
    await settle();
    expect(m.client.calls).toContain('create_contact');
    expect(m.client.calls).not.toContain('create_task');
    expect(await tasksOf(p.id)).toHaveLength(0);
    expect(assignee.selectedOptions[0].textContent).toBe('SYNTHETIC Gutter company');
    expect(window.location.search).toContain('task=new');

    byText(taskForm(m), 'button', 'Add task').click();
    await settle();
    const [t] = await tasksOf(p.id);
    expect(t.title).toBe('SYNTHETIC Hang gutters');
    expect(t.assignee_kind).toBe('contact');
    expect(t.assignee_name).toBe('SYNTHETIC Gutter company');
    expect(await contactsNamed('SYNTHETIC Gutter company')).toHaveLength(1);
  });

  it('the main button with a typed name not yet added saves nothing, keeps the name and says how to finish', async () => {
    const p = await project('SYNTHETIC Unfinished build');
    const m = mount(cast.owner);
    await go(m, `/p/${p.id}?task=new`);
    setValue(fieldByLabel(taskForm(m), 'Task'), 'SYNTHETIC Seal driveway');
    setValue(fieldByLabel(taskForm(m), 'Assignee'), '__new');
    setValue(fieldByLabel(adder(m), 'Name'), 'SYNTHETIC Paving company');
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Add task').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(await tasksOf(p.id)).toHaveLength(0);
    expect(taskForm(m).textContent).toContain('Finish the new name first');
    expect(taskForm(m).textContent).toContain('Add name');
    expect(fieldByLabel(adder(m), 'Name').value).toBe('SYNTHETIC Paving company');
    expect(adder(m).hidden).toBe(false);
    expect(fieldByLabel(taskForm(m), 'Task').value).toBe('SYNTHETIC Seal driveway');

    // An empty name is unfinished too.
    setValue(fieldByLabel(adder(m), 'Name'), '');
    byText(taskForm(m), 'button', 'Add task').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Finish the new name first');

    // Finishing it, then saving, assigns the company.
    setValue(fieldByLabel(adder(m), 'Name'), 'SYNTHETIC Paving company');
    byText(adder(m), 'button', 'Add name').click();
    await settle();
    byText(taskForm(m), 'button', 'Add task').click();
    await settle();
    const [t] = await tasksOf(p.id);
    expect(t.assignee_name).toBe('SYNTHETIC Paving company');
  });

  it('saving while the name is still being added waits: no task is written until the name is in', async () => {
    const p = await project('SYNTHETIC Slow name build');
    const m = mount(cast.owner);
    await go(m, `/p/${p.id}?task=new`);
    setValue(fieldByLabel(taskForm(m), 'Task'), 'SYNTHETIC Paint trim');
    setValue(fieldByLabel(taskForm(m), 'Assignee'), '__new');
    const name = fieldByLabel(adder(m), 'Name');
    setValue(name, 'SYNTHETIC Paint company');
    m.client.delayMs = 40;
    m.client.calls.length = 0;
    pressEnter(name);
    // The name is on its way; Enter again and the main button both refuse.
    pressEnter(name);
    byText(taskForm(m), 'button', 'Add task').click();
    await settle(5);
    expect(taskForm(m).textContent).toContain('still being added');
    await new Promise((r) => setTimeout(r, 120));
    await settle();
    m.client.delayMs = 0;
    expect(m.client.calls.filter((c) => c === 'create_contact')).toHaveLength(1);
    expect(m.client.calls).not.toContain('create_task');
    expect(await tasksOf(p.id)).toHaveLength(0);
    byText(taskForm(m), 'button', 'Add task').click();
    await settle();
    const [t] = await tasksOf(p.id);
    expect(t.assignee_name).toBe('SYNTHETIC Paint company');
  });

  it('on an existing task, Save with an unfinished name keeps the old assignee; Enter then Save changes it', async () => {
    const p = await project('SYNTHETIC Existing assignee build');
    const [t0] = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'create_task', {
      p_project_id: p.id, p_kind: 'task', p_title: 'SYNTHETIC Insulate attic', p_assignee_user_id: cast.homeMember.id,
    }));
    const m = mount(cast.owner);
    await go(m, `/p/${p.id}?task=${t0.id}`);
    setValue(fieldByLabel(taskForm(m), 'Assignee'), '__new');
    const name = fieldByLabel(adder(m), 'Name');
    setValue(name, 'SYNTHETIC Insulation company');
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Save').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Finish the new name first');
    expect(taskForm(m).textContent).not.toContain('No changes to save');

    pressEnter(fieldByLabel(adder(m), 'Name'));
    await settle();
    expect(m.client.calls).toEqual(['create_contact']);
    byText(taskForm(m), 'button', 'Save').click();
    await settle();
    const [t] = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'get_task', { p_task_id: t0.id }));
    expect(t.assignee_kind).toBe('contact');
    expect(t.assignee_name).toBe('SYNTHETIC Insulation company');
    expect(panel(m)).toBeTruthy();
  });
});

describe('Reapply after a conflict uses the form as it is now (review round 6, Fix 3)', () => {
  async function conflicted(title) {
    const p = await project(`SYNTHETIC ${title} build`);
    const [t0] = await asUser(db, cast.owner.id, (tx) => rpc(tx, 'create_task', {
      p_project_id: p.id, p_kind: 'task', p_title: `SYNTHETIC ${title}`,
    }));
    const m = mount(cast.owners[0]);
    await go(m, `/p/${p.id}?task=${t0.id}`);
    // The other tab saves first.
    await asUser(db, cast.owners[1].id, (tx) => rpc(tx, 'update_task', {
      p_task_id: t0.id, p_expected_version: t0.version, p_changes: { title: `SYNTHETIC ${title} (other tab)` },
    }));
    setValue(fieldByLabel(taskForm(m), 'Description'), 'SYNTHETIC Delivery Friday');
    byText(taskForm(m), 'button', 'Save').click();
    await settle();
    expect(taskForm(m).textContent).toContain('Someone else saved this task while you were editing');
    const get = async () => (await asUser(db, cast.owner.id, (tx) => rpc(tx, 'get_task', { p_task_id: t0.id })))[0];
    return { m, t0, get };
  }

  it('a correction made on the conflict screen is what Reapply saves; the other tab\'s title survives', async () => {
    const { m, get } = await conflicted('Delivery');
    setValue(fieldByLabel(taskForm(m), 'Description'), 'SYNTHETIC Delivery Monday');
    setValue(fieldByLabel(taskForm(m), 'Status'), 'in_progress');
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    const t = await get();
    expect(t.version).toBe(3);
    expect(t.description).toBe('SYNTHETIC Delivery Monday');
    expect(t.status).toBe('in_progress');
    expect(t.title).toBe('SYNTHETIC Delivery (other tab)');
    expect(fieldByLabel(taskForm(m), 'Description').value).toBe('SYNTHETIC Delivery Monday');
  });

  it('a field put back to its original value on the conflict screen is not sent, so the other tab\'s value stays', async () => {
    const { m, get } = await conflicted('Revert');
    // Mine: the title too, then put back as it was when the form opened.
    setValue(fieldByLabel(taskForm(m), 'Task'), 'SYNTHETIC Revert (mine)');
    setValue(fieldByLabel(taskForm(m), 'Task'), 'SYNTHETIC Revert');
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    const t = await get();
    expect(t.title).toBe('SYNTHETIC Revert (other tab)');
    expect(t.description).toBe('SYNTHETIC Delivery Friday');
  });

  it('an invalid correction is refused at Reapply, keeps the conflict choices and saves nothing', async () => {
    const { m, get } = await conflicted('Invalid');
    setValue(fieldByLabel(taskForm(m), 'Task'), '   ');
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Give it a title.');
    expect(byText(taskForm(m), 'button', 'Reapply my changes')).toBeTruthy();
    expect((await get()).version).toBe(2);

    // An unfinished new name blocks Reapply as it blocks Save.
    setValue(fieldByLabel(taskForm(m), 'Task'), 'SYNTHETIC Invalid');
    setValue(fieldByLabel(taskForm(m), 'Assignee'), '__new');
    setValue(fieldByLabel(adder(m), 'Name'), 'SYNTHETIC Unfinished company');
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Finish the new name first');
    expect((await get()).version).toBe(2);
  });

  it('nothing of mine left to reapply: says so and saves nothing', async () => {
    const { m, get } = await conflicted('Nothing');
    setValue(fieldByLabel(taskForm(m), 'Description'), '');
    m.client.calls.length = 0;
    byText(taskForm(m), 'button', 'Reapply my changes').click();
    await settle();
    expect(m.client.calls).toEqual([]);
    expect(taskForm(m).textContent).toContain('Nothing of yours to reapply');
    expect((await get()).version).toBe(2);
  });
});
