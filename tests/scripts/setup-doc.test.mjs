// docs/SETUP.md is the procedure Hank follows. These checks hold its order
// to the review (P1-3, P1-4): nothing is used before it exists, the drill
// runs on synthetic data before any real person is enrolled, and the one-
// serving-project rule is kept through the drill.

import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { repoRoot, migrationFiles } from '../db/harness.mjs';
import { ciDefinition } from './ci-definition.mjs';

const doc = readFileSync(join(repoRoot, 'docs', 'SETUP.md'), 'utf8');
const sections = doc.split(/^## /m).slice(1).map((s) => ({ title: s.split('\n')[0], body: s }));
const section = (re) => {
  const s = sections.find((x) => re.test(x.title));
  if (!s) throw new Error(`SETUP.md has no section matching ${re}`);
  return s;
};
const at = (needle, from = 0) => {
  const i = doc.indexOf(needle, from);
  if (i < 0) throw new Error(`SETUP.md does not contain ${needle}`);
  return i;
};

describe('docs/SETUP.md order', () => {
  it('exposes eden_api only after the migrations create it (P1-4)', () => {
    expect(at('Exposed schemas')).toBeGreaterThan(at('db push'));
  });

  it('lists the PostgreSQL client tools with a version check before anything uses them (P1-4)', () => {
    const need = section(/What you need/).body;
    expect(need).toMatch(/libpq/);
    expect(need).toMatch(/psql --version/);
    expect(need).toMatch(/pg_restore --version/);
    expect(need).toMatch(/17 or later/);
  });

  it('restores with restore:apply, which stops on the first error, not hand-typed commands (P1-1)', () => {
    const drill = section(/Restore drill/).body;
    expect(drill).toContain('npm run restore:apply --');
    expect(drill).not.toMatch(/^\s*pg_restore /m);
    expect(drill).toContain('npm run restore:verify --');
  });

  it('runs the drill on synthetic identities before any real person is enrolled (P1-3)', () => {
    const synthetic = sections.findIndex((s) => /Synthetic test accounts/.test(s.title));
    const drill = sections.findIndex((s) => /Restore drill/.test(s.title));
    const real = sections.findIndex((s) => /Real users/.test(s.title));
    expect(synthetic).toBeGreaterThanOrEqual(0);
    expect(synthetic).toBeLessThan(drill);
    expect(drill).toBeLessThan(real);
    const body = sections[synthetic].body;
    expect(body).toMatch(/six/i);
    expect(body).not.toMatch(/family|cleaning manager's own/i);
  });

  it('changes the synthetic roster after the snapshot, closes production before opening the drill, and reopens it after (P1-3)', () => {
    const drill = section(/Restore drill/).body;
    const i = (s) => {
      const k = drill.indexOf(s);
      if (k < 0) throw new Error(`the drill does not contain ${s}`);
      return k;
    };
    expect(i('COMPLETE')).toBeLessThan(i('downgrade'));
    expect(i('npm run access:close')).toBeLessThan(i('--synthetic-data'));
    expect(drill).toMatch(/mark production `closed`/);
    expect(i('--synthetic-data')).toBeLessThan(i('`deleted`'));
    expect(drill).toMatch(/Reopen production/);
    expect(i('`deleted`')).toBeLessThan(i('Reopen production'));
    // The positive closed-gate check stays, before roster:apply.
    expect(i('gate holds')).toBeLessThan(i('npm run roster:apply'));
    // How the drill is reached: a local app pointed at the drill only.
    expect(drill).toContain('npm run dev');
    expect(drill).toContain('/auth/v1/callback');
  });
});

// Shell code blocks of the document: [{ text, lines }].
const codeBlocks = [...doc.matchAll(/^[ \t]*```(\w*)\n([\s\S]*?)^[ \t]*```/gm)]
  .filter((m) => ['sh', 'bash', 'zsh', ''].includes(m[1]))
  .map((m) => m[2].replace(/^ {3,4}/gm, ''));
// Commands as typed: continuation lines joined.
const commands = codeBlocks.flatMap((b) => b.replace(/\\\n\s*/g, ' ').split('\n'));

describe('docs/SETUP.md keeps database passwords out of shell history (review round 2, P0-4)', () => {
  it('no typed command carries a connection string or a password', () => {
    for (const c of commands) {
      expect(c, c).not.toMatch(/postgres(ql)?:\/\//);
      expect(c, c).not.toMatch(/<[^>]*(string|password)[^>]*>/i);
      expect(c, c).not.toMatch(/PGPASSWORD=|password=/i);
    }
  });

  it('psql runs from connection options without a password and prompts for it with -W', () => {
    const psql = commands.filter((c) => /^\s*psql\b/.test(c) && !/--version/.test(c));
    expect(psql.length).toBeGreaterThan(0);
    for (const c of psql) {
      expect(c, c).toMatch(/\s-W\b/);
      expect(c, c).toMatch(/sslmode=verify-full/);
      expect(c, c).toMatch(/sslrootcert=/);
    }
  });

  it('the documented psql command leaves no password in zsh history', () => {
    const zsh = '/bin/zsh';
    let has = true;
    try {
      execFileSync(zsh, ['-f', '-c', 'true']);
    } catch {
      has = false;
    }
    if (!has) return; // CI (Linux) has no zsh; the two checks above still hold.
    const psql = commands.find((c) => /^\s*psql\b/.test(c) && !/--version/.test(c));
    // An interactive zsh with history on, psql replaced by a no-op, the
    // placeholders filled with SYNTHETIC values.
    const home = mkdtempSync(join(tmpdir(), 'eden-hist-'));
    const hist = join(home, '.zsh_history');
    // A connection-string placeholder is filled the way step 8 builds the
    // string, with a SYNTHETIC password; every other placeholder plainly.
    // Built through URL so no connection-string-with-password literal sits
    // in this public file (check:public).
    const filled = new URL('postgresql://pooler.example.test:5432/postgres');
    filled.username = 'postgres.synthetic';
    filled.password = 'SYNTHETICPW';
    const typed = psql
      .replace(/<[^>]*string[^>]*>/gi, filled.toString())
      .replace(/<[^>]+>/g, 'SYNTHETIC')
      .replace(/\s#.*$/, '');
    execFileSync(zsh, ['-f', '-i', '-c', [
      `HISTFILE=${hist}; SAVEHIST=100; HISTSIZE=100; setopt INC_APPEND_HISTORY`,
      'psql() { :; }',
      `print -s -- ${JSON.stringify(typed)}`,
      'fc -W',
    ].join('\n')], { env: { HOME: home, PATH: process.env.PATH }, stdio: 'ignore' });
    const saved = readFileSync(hist, 'utf8');
    expect(saved).toContain('psql');
    expect(saved).not.toContain('SYNTHETICPW');
    expect(saved).not.toMatch(/password=|:\/\/[^@\s]*:[^@\s]*@/i);
  });
});

describe('docs/SETUP.md drill proves who is in the copy (review round 2, P1-2)', () => {
  const drill = section(/Restore drill/).body;

  it('step 9 records the six test accounts in a private expected-accounts file', () => {
    const s9 = section(/Synthetic test accounts/).body;
    expect(s9).toMatch(/expected-accounts file/);
    expect(s9).toContain('user_id,google_subject');
  });

  it('restore:verify and every --synthetic-data opening check the copy against that file', () => {
    expect(drill).toMatch(/npm run restore:verify -- <decrypted set folder> --expected-accounts <expected-accounts file>/);
    const opens = doc.split('\n').filter((l) => l.includes('--synthetic-data') && l.includes('npm run access:open'));
    expect(opens.length).toBeGreaterThan(0);
    for (const l of opens) expect(l, l).toContain('--expected-accounts');
  });

  it('roster:show is not offered as the proof that the set is synthetic', () => {
    const s1 = drill.split(/\n2\. /)[0];
    expect(s1).not.toMatch(/roster:show[^.]*confirm only the six test accounts/);
    expect(s1).toMatch(/Authentication → Users/);
  });
});

// The open pull request CI is activated on. #2 (Stage 1) was merged before
// CI was active; the review round 4 fixes are #3 (review round 4, Fix 1).
const PR = 3;

describe('docs/SETUP.md: the guard, CI and a passing check come before setup (review round 3, P1-1)', () => {
  const titles = sections.map((s) => s.title);
  const beforeIdx = titles.findIndex((t) => /^Before setup/.test(t));
  const before = sections[beforeIdx]?.body || '';
  const b = (s) => {
    // `git push` means the typed command (a code-block line), not prose.
    const k = s === 'git push' ? before.search(/^[ \t]*git push[ \t]*$/m) : before.indexOf(s);
    if (k < 0) throw new Error(`the before-setup section does not contain ${s}`);
    return k;
  };

  it('is the first section, ahead of step 0 and its npm ci on main', () => {
    expect(beforeIdx).toBe(0);
    expect(titles.findIndex((t) => /What you need/.test(t))).toBe(1);
    expect(section(/What you need/).body).toMatch(/merged[\s\S]*npm ci/);
    // Nothing in it installs or tests: main has no package.json until the merge.
    const blocks = [...before.matchAll(/```(?:sh)?\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n');
    expect(blocks).not.toMatch(/^\s*npm /m);
  });

  it('sets the deny-list and the hook before the first push, then activates CI and pushes', () => {
    expect(b('EDEN_DENYLIST_FILE')).toBeLessThan(b('git config core.hooksPath .githooks'));
    expect(b('git config core.hooksPath .githooks')).toBeLessThan(b('git mv docs/ci/github-actions-ci.yml .github/workflows/ci.yml'));
    expect(b('git mv docs/ci/github-actions-ci.yml .github/workflows/ci.yml')).toBeLessThan(b('git push'));
    // No push command of any kind before the hook is on.
    expect(before.slice(0, b('git config core.hooksPath .githooks'))).not.toMatch(/^[ \t]*git push/m);
  });

  it('requires a passing check on the pushed head, makes it required on main, and merges only then', () => {
    expect(b('git push')).toBeLessThan(b(`gh pr checks ${PR} --watch`));
    expect(before).toContain('headRefOid');
    expect(before).toContain('git rev-parse HEAD');
    expect(b(`gh pr checks ${PR} --watch`)).toBeLessThan(b('require the status check `test`'));
    expect(b('require the status check `test`')).toBeLessThan(b(`Merge #${PR} only`));
  });

  it('names the check the workflow actually produces', () => {
    const wf = ciDefinition().text;
    const job = wf.match(/^jobs:\n {2}([\w-]+):/m)?.[1];
    expect(job).toBe('test');
    expect(wf).not.toMatch(/^ {4}name:/m); // so the check run is named after the job id
    expect(before).toContain(`\`${job}\` **pass**`);
  });

  it('step 7 no longer carries a first push or the activation', () => {
    const s7 = section(/^7\. CI/).body;
    expect(s7).not.toContain('git push');
    expect(s7).not.toContain('gh pr checkout');
  });
});

describe('docs/SETUP.md runs the hosted Realtime check after enrollment (review round 3, P1-5)', () => {
  const s9 = section(/Synthetic test accounts/).body;
  const k = (s) => {
    const i = s9.indexOf(s);
    if (i < 0) throw new Error(`step 9 does not contain ${s}`);
    return i;
  };

  it('a runnable command, after the roster, the open gate and the synthetic projects', () => {
    expect(k('npm run realtime:check')).toBeGreaterThan(k('npm run roster:apply -- <roster file>'));
    expect(k('npm run realtime:check')).toBeGreaterThan(k('npm run access:open'));
    expect(k('npm run realtime:check')).toBeGreaterThan(k('SYNTHETIC Test cottage'));
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['realtime:check']).toBe('node scripts/realtime-check.mjs');
  });

  it('covers the manager, a same-workspace member and a signed-out client, changes in both workspaces, zero deliveries', () => {
    const step = s9.slice(k('Realtime acceptance check'));
    for (const s of ['Manager', 'Helper', 'signed-out client', 'home_building', 'stay_eden_ops', '0 changes delivered', 'realtime:check PASSED']) {
      expect(step).toContain(s);
    }
  });

  it('passes only on active or expectedly refused streams, and says what a pending stream means (review round 5, Blocker)', () => {
    const step = s9.slice(k('Realtime acceptance check'));
    for (const s of ['`active`', '`refused (RealtimeDisabledForConfiguration)`', 'joined but never confirmed by Postgres',
      'with a service error', 'nothing was written']) {
      expect(step).toContain(s);
    }
    expect(step).not.toContain('every channel `subscribed` or `denied`');
  });

  it('the acceptance map points at it, not at the publication and HTTP checks alone', () => {
    const stage = readFileSync(join(repoRoot, 'docs', 'STAGE1.md'), 'utf8');
    const row = stage.split('\n').find((l) => l.startsWith('| Realtime'));
    expect(row).toContain('npm run realtime:check');
    expect(row).toContain('§9.8');
    expect(row).not.toMatch(/§3, §6\)/);
  });
});

describe('docs/SETUP.md read-backs match this head (review round 3, P1-2 and P2-3)', () => {
  it('the migration read-back names every migration', () => {
    for (const f of migrationFiles()) expect(doc).toContain(`\`${f.split('_')[0]}\``);
    expect(doc).not.toContain('both Stage 1 migrations');
  });

  it('the drill carries the COMPLETE marker into the decrypted folder', () => {
    const drill = section(/Restore drill/).body;
    expect(drill).toContain('cp <private folder>/<timestamp>/COMPLETE <decrypted set folder>/COMPLETE');
    expect(drill.indexOf('/COMPLETE <decrypted set folder>/COMPLETE')).toBeLessThan(drill.indexOf('npm run restore:apply --'));
  });
});

describe('docs/SETUP.md Scheduler targets (review round 2, P1-3)', () => {
  const block = codeBlocks.find((b) => b.includes('gcloud scheduler jobs create http'));

  it('names each target outright: no shell variable before :run, which zsh reads as a :r modifier', () => {
    expect(block).toContain('/jobs/eden-backup:run"');
    expect(block).toContain('/jobs/eden-backup-watch:run"');
    expect(block).not.toMatch(/\$\{?\w+\}?:run/);
  });

  for (const shell of ['/bin/zsh', '/bin/bash']) {
    it(`expands to the two Cloud Run job targets in ${shell}`, () => {
      try {
        execFileSync(shell, ['-c', 'true']);
      } catch {
        return; // not installed here (CI has no zsh)
      }
      // gcloud replaced by printing its --uri value; placeholders SYNTHETIC.
      const script = 'gcloud() { while [ $# -gt 0 ]; do [ "$1" = --uri ] && printf "%s\\n" "$2"; shift; done; }\n'
        + block.replace(/<p>/g, 'p-synthetic').replace(/<r>/g, 'us-central1');
      const out = execFileSync(shell, ['-c', script], { encoding: 'utf8' }).trim().split('\n');
      expect(out).toEqual([
        'https://run.googleapis.com/v2/projects/p-synthetic/locations/us-central1/jobs/eden-backup:run',
        'https://run.googleapis.com/v2/projects/p-synthetic/locations/us-central1/jobs/eden-backup-watch:run',
      ]);
    });
  }
});

describe('docs/SETUP.md review round 4', () => {
  const s9 = section(/Synthetic test accounts/).body;
  const drill = section(/Restore drill/).body;

  it('Fix 2: the Realtime tokens come from separate browser profiles, never shared private windows', () => {
    const step = s9.slice(s9.indexOf('Realtime acceptance check'));
    expect(step).toContain('separate Chrome profiles');
    expect(step).toContain('Chrome shares one Incognito session across all its Incognito windows');
    expect(step).toContain('PASS  subscribers are who they stand for');
    expect(step).toMatch(/Manager must be a member of Stay Eden only, the Helper a member of Home only/);
    // A timeout, silence or a dropped connection is a failed run, not a pass.
    for (const s of ['timed out', 'no answer', 'dropped while listening', 'echoed k of N probes']) expect(step).toContain(s);
    // No step has several accounts signed in at once in private windows.
    expect(doc).not.toMatch(/private (browser )?window per account/);
    expect(doc).not.toMatch(/three private windows/);
  });

  it('Fix 3: restore:apply takes the register', () => {
    expect(drill).toContain('npm run restore:apply -- <decrypted set folder> --register <register file>');
    expect(drill).toMatch(/no Auth users or identities, no Storage buckets or objects/);
    expect(doc.split('\n').filter((l) => l.includes('npm run restore:apply --')).every((l) => l.includes('--register'))).toBe(true);
  });

  it('Fix 4: 11.8 checks every restored owner in both workspaces and an anonymous Storage download, before roster:apply', () => {
    const i = (s) => {
      const k = drill.indexOf(s);
      if (k < 0) throw new Error(`the drill does not contain ${s}`);
      return k;
    };
    expect(drill).toContain('4 owners × 2 workspaces, is_member false, no workspace listed');
    expect(i('/storage/v1/object/receipts/SYNTHETIC-probe')).toBeLessThan(i('npm run roster:apply'));
    expect(i('/storage/v1/bucket')).toBeLessThan(i('npm run roster:apply'));
    expect(i('/graphql/v1')).toBeLessThan(i('npm run roster:apply'));
    expect(i('/rest/v1/rpc/my_workspaces')).toBeLessThan(i('npm run roster:apply'));
    expect(drill).toContain('400 or 404, never 200');
  });
});

describe('docs/SETUP.md review round 5, Fix 2: later drills have their own path', () => {
  const drill = section(/Restore drill/).body;
  const realUsers = section(/Real users/).body;
  // Looked up in the test, so a missing step 14 fails that test, not the file.
  const laterStep = () => section(/Later restore drills/).body;
  const i = (text, s) => {
    const k = text.indexOf(s);
    if (k < 0) throw new Error(`missing: ${s}`);
    return k;
  };

  it('step 11 is the initial drill only and sends a later drill to step 14 before the synthetic roster changes', () => {
    expect(drill).not.toContain('stops after step 11.7');
    expect(i(drill, 'follows step 14')).toBeLessThan(i(drill, 'in the synthetic roster, downgrade Owner C'));
    // The initial drill keeps its six-account and four-owner checks.
    expect(drill).toContain('4 owners × 2 workspaces');
    expect(drill).toContain('--expected-accounts <expected-accounts file>');
  });

  it('step 12 sends later drills to step 14 and rehearses it once after the rosters are swapped', () => {
    expect(realUsers).not.toContain('step 11 stops at 11.8');
    expect(realUsers).toContain('step 14');
    expect(i(realUsers, 'run step 14 on the first set')).toBeGreaterThan(i(realUsers, 'roster:apply -- <roster file> --dry-run'));
  });

  it('step 14 verifies the whole set and every restored owner, runs the signed-out checks, then tears the closed copy down', () => {
    const later = laterStep();
    expect(later).toContain('npm run restore:apply -- <decrypted set folder> --register <register file>');
    const verify = i(later, 'npm run restore:verify -- <decrypted set folder>');
    expect(later).toContain('every restored owner');
    expect(later).toMatch(/current and former|current or revoked/);
    const anon = i(later, '/storage/v1/object/receipts/SYNTHETIC-probe');
    expect(i(later, '/rest/v1/rpc/my_workspaces')).toBeGreaterThan(verify);
    expect(i(later, '/graphql/v1')).toBeGreaterThan(verify);
    expect(i(later, '/storage/v1/bucket')).toBeGreaterThan(verify);
    expect(anon).toBeGreaterThan(verify);
    const teardown = i(later, 'delete the drill project');
    expect(teardown).toBeGreaterThan(anon);
    // Never opened; production and its roster are not touched.
    for (const s of ['access:open', 'roster:apply', '--expected-accounts', '--synthetic-data', 'npm run dev']) expect(later).not.toContain(s);
    expect(later).toMatch(/[Pp]roduction keeps serving/);
  });
});
