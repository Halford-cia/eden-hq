#!/usr/bin/env node
// npm run restore:apply -- <decrypted-set-directory> --register <private project register> [--target <ref>] [--show-errors]
//
// Restores a decrypted Stage 1 set into a NEW, empty Supabase project (never
// in place). Before touching any database it checks the set folder against
// its manifest (the worker's COMPLETE marker certifying that manifest, then
// every file; review round 3, P1-2) and the PostgreSQL client tools (psql and pg_restore 17 or
// later). It prompts for the copy's connection string at a hidden prompt and
// refuses, before its first change (review round 4, Fix 3), unless the
// string's project is the register's entry for a closed drill, rehearsal or
// replacement project, and the database is new: no Eden, no Auth users or
// identities, no Storage objects, no migration ledger, no application
// tables. Then it runs the restore steps in order, each stopping on its first
// error, and stops at the first failed step. Prints step names and pass/fail only; tool messages (which can name
// rows) appear only with --show-errors.
//
// Next: sign out every restored session, then `npm run restore:verify`.

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { connect, promptHidden, checkConnectionString } from './lib/connect.mjs';
import { parseRegister, refFromConnectionString } from './lib/access-core.mjs';
import { registerRefusals, targetRefusals } from './lib/restore-target.mjs';
import { verifySetFiles } from '../backup/lib.mjs';
import {
  restoreSteps, runSteps, libpqEnv, toolMajor, MIN_TOOL_MAJOR,
} from './lib/restore-plan.mjs';

const args = process.argv.slice(2);
const VALUE_FLAGS = ['--register', '--target'];
const dir = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]));
const showErrors = args.includes('--show-errors');
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const USAGE = 'Usage: npm run restore:apply -- <decrypted-set-directory containing manifest.json> --register <private project register> [--target <ref>] [--show-errors]';

if (!dir || !existsSync(join(dir, 'manifest.json'))) {
  console.error(USAGE);
  process.exit(2);
}
const repoRoot = realpathSync(resolve(fileURLToPath(import.meta.url), '..', '..'));
const real = realpathSync(dir);
if (real === repoRoot || real.startsWith(repoRoot + sep)) {
  console.error('Refusing: decrypted backups must stay outside this repository.');
  process.exit(2);
}

function run(cmd, cmdArgs, env = {}) {
  return new Promise((done) => {
    let stderr = '';
    let stdout = '';
    const child = spawn(cmd, cmdArgs, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => done({ code: 127, stdout, stderr: String(e.message) }));
    child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

// 1. The set folder: every required file present and intact.
let manifest;
try {
  manifest = JSON.parse(readFileSync(join(real, 'manifest.json'), 'utf8'));
} catch {
  console.error('Refused: manifest.json cannot be read.');
  process.exit(1);
}
const fileChecks = verifySetFiles(real, manifest);
if (!fileChecks.every((c) => c.ok)) {
  for (const c of fileChecks) console.error(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
  console.error('Refused: the set folder is incomplete or altered. Nothing was restored.');
  process.exit(1);
}

// 2. The client tools.
for (const tool of ['psql', 'pg_restore']) {
  const { code, stdout } = await run(tool, ['--version']);
  const major = toolMajor(stdout);
  if (code !== 0 || major < MIN_TOOL_MAJOR) {
    console.error(`Refused: ${tool} ${MIN_TOOL_MAJOR} or later is required (${code !== 0 ? 'not found' : `found ${major}`}). See docs/SETUP.md, "What you need".`);
    process.exit(2);
  }
}

// 3. The register: the restore goes only where it names a new drill,
// rehearsal or replacement project (review round 4, Fix 3).
const registerPath = flag('--register');
if (!registerPath || !existsSync(registerPath)) {
  console.error('Refused: restore:apply needs --register <private project register> (docs/SETUP.md step 11.5). Nothing was restored.');
  console.error(USAGE);
  process.exit(2);
}
const realRegister = realpathSync(registerPath);
if (realRegister === repoRoot || realRegister.startsWith(repoRoot + sep)) {
  console.error('Refusing: the project register must live outside this repository.');
  process.exit(2);
}
const { entries, errors: registerErrors } = parseRegister(readFileSync(realRegister, 'utf8'));
if (registerErrors.length) {
  console.error('Refused: the register has problems:');
  for (const e of registerErrors) console.error(`  ${e}`);
  process.exit(1);
}

// 4. The target: the register's entry, and a new, empty project.
const conn = await promptHidden('Connection string of the NEW, empty project to restore into (hidden): ');
const problem = checkConnectionString(conn);
if (problem) {
  console.error(`Refused: ${problem}`);
  process.exit(2);
}
const parsedRef = refFromConnectionString(conn);
const targetRef = flag('--target') || parsedRef;
if (!targetRef) {
  console.error('Refused: cannot tell which project that is; pass --target <ref>. Nothing was restored.');
  process.exit(2);
}
if (parsedRef && parsedRef !== targetRef) {
  console.error('Refused: --target does not match the connection string.');
  process.exit(2);
}
const notRegistered = registerRefusals(entries, targetRef);
if (notRegistered.length) {
  for (const r of notRegistered) console.error(`Refused: ${r}`);
  console.error('Nothing was restored. Check the connection string is the new project\'s, from its own password-manager entry.');
  process.exit(1);
}
const db = await connect(conn);
try {
  const { inPlace, reasons } = await targetRefusals(db);
  if (inPlace) {
    console.error('Refused: that database already holds Eden schemas. Never restore in place; create a new project.');
    process.exit(1);
  }
  if (reasons.length) {
    console.error(`Refused: that project is not new and empty (${reasons.join('; ')}). Nothing was restored.`);
    console.error('Check the connection string is the new project\'s. Never restore into a project in use: create a new one.');
    process.exit(1);
  }
} finally {
  await db.end();
}

// 5. The steps, stopping at the first error.
const env = libpqEnv(conn);
const result = await runSteps(restoreSteps(real, env.PGDATABASE), (step) => run(step.cmd, step.args, env),
  ({ step, ok, code, stderr }) => {
    if (ok) {
      console.log(`OK      ${step.name}`);
    } else {
      console.log(`FAILED  ${step.name} (exit ${code})`);
      if (showErrors && stderr) console.error(stderr.trim());
    }
  });
if (!result.ok) {
  console.error('Stopped at the first error; later steps were not run. The copy is incomplete: delete the project and start again'
    + (showErrors ? '.' : ' (rerun with --show-errors to see the tool\'s message).'));
  process.exit(1);
}
console.log('restore:apply finished. The access gate is closed (its data is never in a set).');
console.log('Next: sign out every restored session (Authentication → Users), then npm run restore:verify -- <the same folder>.');
