// Task detail: edit and save, conflicts, updates thread, archive (owners),
// and the new-task form. Failed saves keep what the person typed.

import { h, field, inFlight, moreControl, lostAccess } from '../dom.js';
import { projectUrl } from '../router.js';
import {
  STATUS_LABELS, STATUSES, OPS_KINDS, assigneeValue, assigneeFromValue, fmtDate,
} from '../format.js';

const FIELDS = ['title', 'description', 'assignee', 'status', 'start_on', 'due_on', 'follow_up_on'];

function valuesOf(task) {
  return {
    title: task.title || '',
    description: task.description || '',
    assignee: assigneeValue(task.assignee_kind, task.assignee_id),
    status: task.status || 'ready',
    start_on: task.start_on || '',
    due_on: task.due_on || '',
    follow_up_on: task.follow_up_on || '',
  };
}

/** Changes from `base` to `draft`, in the shape update_task expects. */
export function diffChanges(base, draft, { ops }) {
  const changes = {};
  for (const k of FIELDS) {
    if (k === 'follow_up_on' && !ops) continue;
    if ((draft[k] || '') === (base[k] || '')) continue;
    if (k === 'assignee') changes.assignee = assigneeFromValue(draft.assignee);
    else if (['start_on', 'due_on', 'follow_up_on'].includes(k)) changes[k] = draft[k] || null;
    else changes[k] = draft[k];
  }
  return changes;
}

/**
 * `task` is fetched by the project screen in parallel with the rest of the
 * page (review P1-8), or null for the new-task form.
 */
export async function taskPanel(ctx, { route, project, ws, assignees, backUrl, task: fetched = null }) {
  const ops = ws.kind === 'stay_eden_ops';
  const isOwner = ws.role === 'owner';
  const isNew = route.task === 'new';
  const task = isNew ? null : fetched;
  if (task && task.project_id !== project.id) {
    // A task from another project: show it under its own project.
    await ctx.navigate(projectUrl(task.project_id, { task: task.id }), { replace: true });
    return h('div');
  }
  let base = task ? valuesOf(task) : valuesOf({ status: 'ready' });

  const back = h('a', {
    class: 'back', href: backUrl,
    onClick: (e) => { e.preventDefault(); ctx.navigate(backUrl); },
  }, `‹ ${project.name}`);

  // Controls
  const title = h('input', { type: 'text', required: true, maxlength: 200, value: base.title, autocomplete: 'off' });
  const kind = ops && isNew
    ? h('select', null, Object.entries(OPS_KINDS).map(([k, label]) => h('option', { value: k }, label)))
    : null;
  const assignee = assigneeSelect(assignees, task, base.assignee, isOwner);
  const status = h('select', null, STATUSES.map((s) => h('option', { value: s, selected: base.status === s }, STATUS_LABELS[s])));
  const start = h('input', { type: 'date', value: base.start_on });
  const due = h('input', { type: 'date', value: base.due_on });
  const followUp = ops ? h('input', { type: 'date', value: base.follow_up_on }) : null;
  const description = h('textarea', { rows: 4, maxlength: 8000, value: base.description });
  const msg = h('div', { class: 'message', role: 'alert' });
  const readOnly = Boolean(task?.archived) || Boolean(project.archived);
  for (const c of [title, assignee, status, start, due, followUp, description]) {
    if (c && readOnly) c.disabled = true;
  }

  // Inline "add a recorded name" for owners.
  const adder = isOwner ? contactAdder(ctx, ws, assignee) : null;
  const newContact = adder ? adder.box : null;
  assignee.addEventListener('change', () => {
    if (newContact) newContact.hidden = assignee.value !== '__new';
  });

  // While "+ Add a person or company…" is chosen the assignee is not known
  // yet: the form never saves in that state, and never substitutes the
  // previous assignment for it (review round 6, Fix 2).
  const draft = () => ({
    title: title.value.trim(),
    description: description.value.trim(),
    assignee: assignee.value,
    status: status.value,
    start_on: start.value,
    due_on: due.value,
    follow_up_on: followUp ? followUp.value : '',
  });

  /**
   * The form as it is now, checked: { draft } or { error } (shown, with
   * focus moved to the field to fix). Used by Save and by Reapply after a
   * conflict, so both send what is on screen (review round 6, Fix 3), and
   * neither sends anything while a date field holds an unreadable date.
   */
  function checkedDraft() {
    // A date the browser cannot read (02/30/2027 typed into the field) has
    // value '' and validity.badInput. Read as '', it would be sent as a
    // removal of the saved date. Reapply is a plain button, so the browser's
    // own check never runs for it: the form checks first (review round 7, P1).
    for (const [control, label] of [[start, 'Start'], [due, 'Due'], [followUp, 'Follow up']]) {
      if (!control || control.validity?.valid !== false) continue;
      control.focus();
      control.reportValidity?.();
      return { error: `${label} is not a real date. Correct it or clear the field.` };
    }
    const d = draft();
    if (d.assignee === '__new') {
      if (adder?.busy()) return { error: 'The new name is still being added. Wait a moment, then save again.' };
      adder?.focus();
      return {
        error: 'Finish the new name first: type it and press Add name (or Enter), or choose an assignee from the list.',
      };
    }
    if (!d.title) {
      title.focus();
      return { error: 'Give it a title.' };
    }
    if (d.start_on && d.due_on && d.start_on > d.due_on) {
      return { error: 'Start must be on or before the due date.' };
    }
    return { draft: d };
  }

  const submitBtn = readOnly ? null
    : h('button', { class: 'primary', type: 'submit' }, isNew ? (ops ? 'Add item' : 'Add task') : 'Save');
  // One create or save per tap, however slow the answer (review P1-7).
  const save = inFlight(saveNow, () => [submitBtn]);

  async function saveNow() {
    msg.replaceChildren();
    const checked = checkedDraft();
    if (checked.error) {
      msg.append(h('p', { class: 'error' }, checked.error));
      return;
    }
    const d = checked.draft;
    try {
      if (isNew) {
        const created = await ctx.api.createTask(project.id, {
          kind: ops ? kind.value : 'task',
          title: d.title,
          description: d.description,
          assignee: assigneeFromValue(d.assignee),
          status: d.status,
          start_on: d.start_on,
          due_on: d.due_on,
          follow_up_on: d.follow_up_on,
        });
        ctx.invalidate();
        await ctx.navigate(projectUrl(project.id, { ...route, task: created.id }), { replace: true });
        return;
      }
      const changes = diffChanges(base, d, { ops });
      if (!Object.keys(changes).length) {
        msg.append(h('p', { class: 'ok' }, 'No changes to save.'));
        return;
      }
      await ctx.api.updateTask(task.id, task.version, changes);
      ctx.invalidate();
      await ctx.render();
    } catch (err) {
      // Access is gone: the task, its thread and this form leave the screen,
      // and the next screen reads memberships afresh (review round 3, P0).
      if (await lostAccess(ctx, err)) return;
      if (err.kind === 'conflict') {
        showConflict();
      } else {
        // Keep the person's input; say what went wrong.
        msg.append(h('p', { class: 'error' }, err.message));
      }
    }
  }

  function showConflict() {
    const reapplyBtn = h('button', { type: 'button', class: 'primary' }, 'Reapply my changes');
    const note = h('div', { role: 'alert' });
    const reapply = inFlight(async () => {
      note.replaceChildren();
      // What is on screen now, against the version this form opened with:
      // a correction made after the warning is included, and fields left
      // as they were keep the other person's values (review round 6, Fix 3).
      const checked = checkedDraft();
      if (checked.error) {
        note.append(h('p', { class: 'error' }, checked.error));
        return;
      }
      const mineChanges = diffChanges(base, checked.draft, { ops });
      if (!Object.keys(mineChanges).length) {
        note.append(h('p', { class: 'error' }, 'Nothing of yours to reapply. Reload to see the other changes.'));
        return;
      }
      try {
        const fresh = await ctx.api.getTask(task.id);
        await ctx.api.updateTask(fresh.id, fresh.version, mineChanges);
        ctx.invalidate();
        await ctx.render();
      } catch (err) {
        if (await lostAccess(ctx, err)) return;
        if (err.kind === 'conflict') {
          msg.replaceChildren(h('p', { class: 'error' }, 'It changed again. Reload and try once more.'));
        } else {
          msg.replaceChildren(h('p', { class: 'error' }, err.message));
        }
      }
    }, () => [reapplyBtn]);
    reapplyBtn.addEventListener('click', () => reapply());
    msg.replaceChildren(h('div', { class: 'conflict' },
      h('p', null, 'Someone else saved this task while you were editing. Your changes are not saved yet. '
        + 'You can still change the form; Reapply saves it as it is then.'),
      note,
      h('button', {
        type: 'button',
        onClick: async () => { ctx.invalidate(); await ctx.render(); },
      }, 'Reload (discard mine)'),
      reapplyBtn));
  }

  const form = h('form', {
    class: 'task-form',
    onSubmit: (e) => {
      e.preventDefault();
      save();
    },
  },
    field(ops ? 'Item' : 'Task', title),
    kind ? field('Type', kind) : null,
    field('Assignee', assignee),
    newContact,
    field('Status', status),
    h('div', { class: 'two' }, field('Start', start), field('Due', due)),
    followUp ? field('Follow up', followUp) : null,
    field('Description', description),
    msg,
    submitBtn);

  const parts = [back, h('h2', null, isNew ? (ops ? 'New item' : 'New task') : task.title)];
  if (task) {
    parts.push(h('p', { class: 'muted' },
      [ops ? OPS_KINDS[task.kind] : null, task.created_by_name ? `Added by ${task.created_by_name}` : null,
        task.archived ? 'Archived' : null].filter(Boolean).join(' · ')));
  }
  parts.push(form);
  if (task && isOwner && !project.archived) {
    const archiveBtn = h('button', { type: 'button' }, task.archived ? 'Restore' : 'Archive');
    const archive = inFlight(async () => {
      try {
        await ctx.api.setTaskArchived(task.id, task.version, !task.archived);
      } catch (err) {
        if (await lostAccess(ctx, err)) return;
        msg.replaceChildren(h('p', { class: 'error' }, err.kind === 'conflict'
          ? 'Someone else changed this task. Reload and try again.' : err.message));
        return;
      }
      ctx.invalidate();
      await ctx.render();
    }, () => [archiveBtn]);
    archiveBtn.addEventListener('click', () => archive());
    parts.push(archiveBtn);
  }
  if (task) parts.push(updatesThread(ctx, task, readOnly));
  return h('div', { class: 'task-panel' }, parts);
}

function assigneeSelect(assignees, task, current, isOwner) {
  const options = [h('option', { value: '' }, 'Unassigned')];
  const values = new Set();
  const members = assignees.filter((a) => a.assignee_kind === 'member');
  const contacts = assignees.filter((a) => a.assignee_kind === 'contact');
  if (members.length) {
    options.push(h('optgroup', { label: 'Members' }, members.map((a) => {
      values.add(`member:${a.id}`);
      return h('option', { value: `member:${a.id}`, selected: current === `member:${a.id}` }, a.display_name);
    })));
  }
  if (contacts.length) {
    options.push(h('optgroup', { label: 'People and companies' }, contacts.map((a) => {
      values.add(`contact:${a.id}`);
      return h('option', { value: `contact:${a.id}`, selected: current === `contact:${a.id}` },
        `${a.display_name}${a.contact_kind === 'vendor' ? ' (company)' : ''}`);
    })));
  }
  if (current && !values.has(current) && task) {
    options.push(h('option', { value: current, selected: true }, task.assignee_name || 'Former assignee'));
  }
  if (isOwner) options.push(h('option', { value: '__new' }, '+ Add a person or company…'));
  return h('select', null, options);
}

function contactAdder(ctx, ws, select) {
  const name = h('input', { type: 'text', maxlength: 120, autocomplete: 'off' });
  const kind = h('select', null, h('option', { value: 'vendor' }, 'Company'), h('option', { value: 'person' }, 'Person'));
  const msg = h('p', { class: 'error', role: 'alert' });
  const addBtn = h('button', { type: 'button' }, 'Add name');
  // Enter in Name adds the name. It never submits the task form around it,
  // which would save the task without this assignee (review round 6, Fix 2).
  name.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    add();
  });
  const add = inFlight(async () => {
    msg.textContent = '';
    if (!name.value.trim()) {
      msg.textContent = 'Type a name.';
      return;
    }
    try {
      const c = await ctx.api.createContact(ws.workspace_id, name.value.trim(), kind.value);
      // The name is recorded whether or not this task is saved: the next
      // form reads the workspace's assignees again (review round 3, P2-2).
      ctx.state.metaCache.delete(`assignees|${ws.workspace_id}`);
      const opt = h('option', { value: `contact:${c.id}`, selected: true }, name.value.trim());
      select.insertBefore(opt, select.lastChild);
      select.value = `contact:${c.id}`;
      box.hidden = true;
    } catch (err) {
      if (await lostAccess(ctx, err)) return;
      msg.textContent = err.message;
    }
  }, () => [addBtn]);
  addBtn.addEventListener('click', () => add());
  const box = h('div', { class: 'panel inline' },
    field('Name', name),
    field('Kind', kind),
    msg,
    addBtn);
  box.hidden = true;
  return {
    box,
    busy: () => add.isBusy(),
    focus: () => name.focus(),
  };
}

function updatesThread(ctx, task, readOnly) {
  const list = h('ol', { class: 'updates', 'aria-label': 'Updates' });
  // Entries posted here while older pages are still unread (review round 3,
  // P1-4). Each moves into its place in `list` when Show more reaches it.
  const recent = h('ol', { class: 'updates recent', 'aria-label': 'Just posted' });
  const recentItems = new Map(); // update id -> its <li> in `recent`
  const shown = new Set(); // update ids in `list`
  let next = task.updates_next;
  const more = h('div', { class: 'more' });
  const entry = (u) => h('li', null,
    h('p', { class: 'muted' }, `${u.author_name || 'Former member'} · ${fmtDate(String(u.created_at).slice(0, 10))}`),
    h('p', { class: 'body' }, u.body));
  const paint = (items) => {
    for (const u of items) {
      if (recentItems.has(u.id)) {
        list.append(recentItems.get(u.id));
        recentItems.delete(u.id);
        shown.add(u.id);
      } else if (!shown.has(u.id)) {
        shown.add(u.id);
        list.append(entry(u));
      }
    }
    if (!next) {
      // The whole thread is read: anything still waiting is the newest.
      for (const li of recentItems.values()) list.append(li);
      recentItems.clear();
    }
    more.replaceChildren(...(next ? moreControl(ctx, 'Show more updates', async () => {
      const stillCurrent = ctx.current();
      const page = await ctx.api.listUpdates(task.id, next);
      if (!stillCurrent()) return;
      next = page.at(-1)?.next_cursor || null;
      paint(page);
    }) : []));
  };
  if (!task.updates.length) list.append(h('li', { class: 'empty' }, 'No updates yet.'));
  paint(task.updates);

  const body = h('textarea', { rows: 2, maxlength: 4000 });
  const msg = h('p', { class: 'error', role: 'alert' });
  const postBtn = h('button', { type: 'submit' }, 'Post update');
  // Posting touches this thread only: the task form above, and anything
  // typed into it, is left alone (review P1-5). One post per tap (P1-7).
  // The write returns the saved entry (id, author, body, time), which is
  // shown at once; nothing is read back, and the loaded pages and the Show
  // more cursor stay as they were (review round 3, P1-4).
  const post = inFlight(async () => {
    msg.textContent = '';
    if (!body.value.trim()) return;
    const stillCurrent = ctx.current();
    let posted;
    try {
      posted = await ctx.api.addUpdate(task.id, body.value.trim());
    } catch (err) {
      // Access is gone: take the task and its thread down (review round 3, P0).
      if (await lostAccess(ctx, err)) return;
      msg.textContent = err.message;
      return;
    }
    if (!stillCurrent()) return;
    body.value = '';
    list.querySelector('li.empty')?.remove();
    const li = entry(posted);
    if (next) {
      // Older entries are still unread: the new one waits after Show more.
      recentItems.set(posted.id, li);
      recent.append(li);
    } else {
      shown.add(posted.id);
      list.append(li);
    }
  }, () => [postBtn]);
  const form = readOnly ? null : h('form', {
    onSubmit: (e) => {
      e.preventDefault();
      post();
    },
  }, field('Add update', body), msg, postBtn);
  return h('section', { class: 'thread' }, h('h3', null, 'Updates'), list, more, recent, form);
}
