// @vitest-environment happy-dom
//
// Screen behaviour from the Stage 1 review, round 4 (457r4), Blocker 1: a
// roster change while the user works in the workspace they keep. No request
// is denied, so nothing calls accessLost(); every navigation must still read
// memberships before it paints the picker or the switcher, so a revoked
// workspace's name, link and former role never reappear. Real UI and api.js
// against the migrations in local Postgres. SYNTHETIC data only.

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  freshDb, seedCast, asUser, rpc, revokeMember, addMember, createAuthUser,
} from '../db/harness.mjs';
import { createApi } from '../../src/api.js';
import { createApp } from '../../src/app.js';
import { fakeSupabase, fakeAuth, fakeBreakpoint, settle } from './fake-supabase.mjs';

let db;
let cast;
let bp;

beforeAll(async () => {
  db = await freshDb();
  cast = await seedCast(db);
});

beforeEach(() => {
  window.scrollTo = () => {};
  bp = fakeBreakpoint(window, { wide: true });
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

/** A fresh account that owns both workspaces, so tests do not share a roster. */
async function ownerOfBoth(label) {
  const u = await createAuthUser(db, label);
  await addMember(db, cast.ws.home_building, u, 'owner');
  await addMember(db, cast.ws.stay_eden_ops, u, 'owner');
  return u;
}

async function stayProject(name) {
  const [p] = await asUser(db, cast.owner.id, (tx) =>
    rpc(tx, 'create_project', { p_workspace_id: cast.ws.stay_eden_ops, p_name: name }));
  return p;
}

function switcherNames(root) {
  const sel = root.querySelector('select.workspace-switcher');
  if (sel) return [...sel.options].map((o) => o.textContent);
  const one = root.querySelector('.workspace-name');
  return one ? [one.textContent] : [];
}

function brand(root) {
  return root.querySelector('header.topbar a.brand');
}

function projectLink(root, name) {
  return [...root.querySelectorAll('a')].find((a) => a.textContent.includes(name));
}

describe('a roster change while working in the kept workspace (review round 4, Blocker 1)', () => {
  it('reopening a project after Home is revoked: the switcher no longer offers Home', async () => {
    const u = await ownerOfBoth('r4-switcher');
    const p = await stayProject('SYNTHETIC R4 Properties');
    const m = mount(u, { path: `/w/${cast.ws.stay_eden_ops}` });
    await m.app.render();
    await settle();
    expect(switcherNames(m.root)).toEqual(expect.arrayContaining(['Home building', 'Stay Eden operations']));

    await revokeMember(db, cast.ws.home_building, u);
    m.client.calls.length = 0;
    projectLink(m.root, 'SYNTHETIC R4 Properties').click();
    await settle();
    expect(window.location.pathname).toBe(`/p/${p.id}`);
    expect(m.client.calls[0]).toBe('my_workspaces');
    expect(m.root.textContent).toContain('SYNTHETIC R4 Properties');
    expect(switcherNames(m.root)).toEqual(['Stay Eden operations']);
    expect(m.root.textContent).not.toContain('Home building');
  });

  it('tapping Eden HQ after Home is revoked: no picker, no Home, no former role', async () => {
    const u = await ownerOfBoth('r4-brand');
    await stayProject('SYNTHETIC R4 Brand project');
    const m = mount(u, { path: `/w/${cast.ws.stay_eden_ops}` });
    await m.app.render();
    await settle();

    await revokeMember(db, cast.ws.home_building, u);
    m.client.calls.length = 0;
    brand(m.root).click();
    await settle();
    expect(m.client.calls[0]).toBe('my_workspaces');
    expect(m.app.state.workspaces.map((w) => w.kind)).toEqual(['stay_eden_ops']);
    expect(m.root.textContent).not.toContain('Choose a workspace');
    expect(m.root.textContent).not.toContain('Home building');
    expect(window.location.pathname).toBe(`/w/${cast.ws.stay_eden_ops}`);
  });

  it('the browser Back button after Home is revoked reads memberships too', async () => {
    const u = await ownerOfBoth('r4-back');
    const p = await stayProject('SYNTHETIC R4 Back project');
    const m = mount(u, { path: '/' });
    await m.app.render();
    await settle();
    expect(m.root.textContent).toContain('Choose a workspace');
    await go(m, `/p/${p.id}`);

    await revokeMember(db, cast.ws.home_building, u);
    m.client.calls.length = 0;
    window.history.back();
    await settle(60);
    expect(m.client.calls).toContain('my_workspaces');
    expect(m.root.textContent).not.toContain('Choose a workspace');
    expect(m.root.textContent).not.toContain('Home building');
  });

  it('a role downgrade shows the current role in the picker, not the former one', async () => {
    const u = await ownerOfBoth('r4-role');
    const m = mount(u, { path: '/' });
    await m.app.render();
    await settle();
    const badges = () => [...m.root.querySelectorAll('.card-link')].map((a) => a.textContent);
    expect(badges()).toEqual(expect.arrayContaining(['Home buildingOwner', 'Stay Eden operationsOwner']));
    await go(m, `/w/${cast.ws.stay_eden_ops}`);

    await addMember(db, cast.ws.home_building, u, 'member');
    brand(m.root).click();
    await settle();
    expect(m.root.textContent).toContain('Choose a workspace');
    expect(badges()).toEqual(expect.arrayContaining(['Home buildingMember', 'Stay Eden operationsOwner']));
    expect(badges()).not.toContain('Home buildingOwner');
  });

  it('a changed roster drops project rows loaded under the old one', async () => {
    const u = await ownerOfBoth('r4-cache');
    const m = mount(u, { path: `/w/${cast.ws.home_building}` });
    await m.app.render();
    await settle();
    await go(m, `/w/${cast.ws.stay_eden_ops}`);
    m.app.state.listCache.set('SYNTHETIC stale key', { rows: ['SYNTHETIC stale'] });
    m.app.state.metaCache.set('SYNTHETIC stale key', { rows: ['SYNTHETIC stale'] });

    await revokeMember(db, cast.ws.home_building, u);
    await go(m, `/w/${cast.ws.stay_eden_ops}`);
    expect(m.app.state.listCache.has('SYNTHETIC stale key')).toBe(false);
    expect(m.app.state.metaCache.has('SYNTHETIC stale key')).toBe(false);
  });

  it('with the roster unchanged, navigation keeps the loaded rows (one membership read, nothing else lost)', async () => {
    const u = await ownerOfBoth('r4-same');
    const m = mount(u, { path: `/w/${cast.ws.stay_eden_ops}` });
    await m.app.render();
    await settle();
    m.app.state.metaCache.set('SYNTHETIC kept key', { rows: [] });
    m.client.calls.length = 0;
    await go(m, `/w/${cast.ws.stay_eden_ops}`);
    expect(m.client.calls.filter((c) => c === 'my_workspaces')).toHaveLength(1);
    expect(m.app.state.metaCache.has('SYNTHETIC kept key')).toBe(true);
    expect(switcherNames(m.root)).toEqual(expect.arrayContaining(['Home building', 'Stay Eden operations']));
  });

  it('a failed membership read shows an error, never the old list', async () => {
    const u = await ownerOfBoth('r4-offline');
    const m = mount(u, { path: `/w/${cast.ws.stay_eden_ops}` });
    await m.app.render();
    await settle();
    m.client.offline = true;
    brand(m.root).click();
    await settle();
    expect(m.root.textContent).not.toContain('Choose a workspace');
    expect(m.root.textContent).not.toContain('Home building');
    expect(m.root.textContent).toContain('Something went wrong');
    m.client.offline = false;
  });
});
