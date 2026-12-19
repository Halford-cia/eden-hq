// The one CI definition, wherever it is (review round 4, Fix 1). The agent's
// token cannot push workflow files, so the workflow ships as a template in
// docs/ci/ and Hank moves it to .github/workflows/ (docs/SETUP.md, "Before
// setup"). Every test that reads it goes through here, so the suites pass in
// both layouts: before the move and after it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../db/harness.mjs';

export const ACTIVE_CI = join('.github', 'workflows', 'ci.yml');
export const TEMPLATE_CI = join('docs', 'ci', 'github-actions-ci.yml');

/** { layout: 'active' | 'template', path, text }; throws unless exactly one exists. */
export function ciDefinition(root = repoRoot) {
  const active = join(root, ACTIVE_CI);
  const template = join(root, TEMPLATE_CI);
  const hasActive = existsSync(active);
  const hasTemplate = existsSync(template);
  if (hasActive && hasTemplate) throw new Error('two CI definitions: the template and the active workflow');
  if (!hasActive && !hasTemplate) throw new Error('no CI definition: neither the template nor the active workflow');
  const path = hasActive ? active : template;
  return { layout: hasActive ? 'active' : 'template', path, text: readFileSync(path, 'utf8') };
}
