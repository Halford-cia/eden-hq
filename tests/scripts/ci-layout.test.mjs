// Review round 4, Fix 1: following docs/SETUP.md "Before setup" (moving the
// CI template into .github/workflows/) made the required check fail, because
// one test still opened the template path. Every read now goes through
// ciDefinition(), and the suites that read it are run here in a copy of the
// repository laid out as it is after the move.

import { describe, it, expect } from 'vitest';
import {
  mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, symlinkSync, renameSync, existsSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { repoRoot } from '../db/harness.mjs';
import { ciDefinition, ACTIVE_CI, TEMPLATE_CI } from './ci-definition.mjs';

function layout(files) {
  const dir = mkdtempSync(join(tmpdir(), 'eden-ci-layout-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

/**
 * A copy of this repository (every tracked and untracked-unignored file, as
 * in the working tree) laid out as it is after SETUP.md "Before setup" step 3,
 * with node_modules shared and a git index, so a suite run inside the copy
 * lists its files exactly as it does here.
 */
function activatedCopy() {
  const copy = mkdtempSync(join(tmpdir(), 'eden-ci-activated-'));
  const files = execFileSync('git', ['-C', repoRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
    .split('\0').filter((rel) => rel && rel !== 'node_modules' && !rel.startsWith('node_modules/'));
  for (const rel of files) {
    if (!existsSync(join(repoRoot, rel))) continue;
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    copyFileSync(join(repoRoot, rel), join(copy, rel));
  }
  // The move exactly as SETUP.md says, unless this tree has had it already
  // (review round 5, Fix 1): then the template is gone and the copy is
  // already active.
  if (ciDefinition(copy).layout === 'template') {
    mkdirSync(join(copy, '.github', 'workflows'), { recursive: true });
    renameSync(join(copy, TEMPLATE_CI), join(copy, ACTIVE_CI));
  }
  expect(ciDefinition(copy).layout).toBe('active');
  execFileSync('git', ['-C', copy, 'init', '-q']);
  execFileSync('git', ['-C', copy, 'add', '-A']);
  symlinkSync(join(repoRoot, 'node_modules'), join(copy, 'node_modules'));
  return copy;
}

/** Run vitest inside `dir`; returns { status, out }. */
function vitestIn(dir, args) {
  const vitest = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
  const env = { ...process.env, CI: '1' };
  delete env.VITEST;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;
  const res = spawnSync(process.execPath, [vitest, 'run', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 480000 });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

describe('the CI definition is found in either layout (review round 4, Fix 1)', () => {
  it('the template alone, before the move', () => {
    const d = ciDefinition(layout({ [TEMPLATE_CI]: 'jobs:\n  test:\n' }));
    expect(d.layout).toBe('template');
    expect(d.text).toContain('test:');
  });

  it('the active workflow alone, after the move', () => {
    const d = ciDefinition(layout({ [ACTIVE_CI]: 'jobs:\n  test:\n' }));
    expect(d.layout).toBe('active');
    expect(d.text).toContain('test:');
  });

  it('both, or neither, is refused', () => {
    expect(() => ciDefinition(layout({ [ACTIVE_CI]: 'a', [TEMPLATE_CI]: 'b' }))).toThrow(/two CI definitions/);
    expect(() => ciDefinition(layout({ 'README.md': 'x' }))).toThrow(/no CI definition/);
  });

  it('no test opens either path itself: only ci-definition.mjs names them', () => {
    const dir = join(repoRoot, 'tests');
    const offenders = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.m?js$/.test(e.name) && e.name !== 'ci-definition.mjs') {
          const text = readFileSync(p, 'utf8');
          if (/['"]github-actions-ci\.yml['"]|['"]workflows['"]\s*,\s*['"]ci\.yml['"]/.test(text)) offenders.push(p.slice(repoRoot.length + 1));
        }
      }
    };
    walk(dir);
    expect(offenders).toEqual([]);
  });

  it('after the SETUP.md move, the setup and public-guard suites pass in a copy of this repository', () => {
    const copy = activatedCopy();
    const runs = [
      ['tests/scripts/setup-doc.test.mjs'],
      ['tests/scripts/public.test.mjs', '-t', 'CI definition'],
    ];
    for (const args of runs) {
      const { status, out } = vitestIn(copy, args);
      expect(out, out.slice(-3000)).not.toContain('ENOENT');
      expect(status, out.slice(-3000)).toBe(0);
      expect(out).toMatch(/Tests\s+\d+ passed/);
    }
  }, 300000);
});

// Review round 5, Fix 1: once Hank has made the move, this file itself runs
// in the active layout, where the copy already holds the workflow and no
// template. The move must then be skipped, not made a second time.
describe('the layout suite itself passes once the move is made (review round 5, Fix 1)', () => {
  it('every layout test passes in a copy where the workflow is already active', () => {
    const copy = activatedCopy();
    const { status, out } = vitestIn(copy, ['tests/scripts/ci-layout.test.mjs', '-t', 'found in either layout']);
    expect(out, out.slice(-3000)).not.toContain('ENOENT');
    expect(status, out.slice(-3000)).toBe(0);
    expect(out).toMatch(/Tests\s+5 passed/);
  }, 600000);
});
