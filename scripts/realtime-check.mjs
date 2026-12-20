#!/usr/bin/env node
// npm run realtime:check
//
// The hosted Realtime acceptance check (docs/SETUP.md step 9.8; review round
// 3, P1-5; round 4, Blocker 2 and Fix 2). Run it after the synthetic roster
// is applied and the gate is open. It asks, at hidden prompts, for the
// project URL, the publishable key and three access tokens copied from three
// separate browser profiles: Owner A (who makes the synthetic changes), the
// Manager (Stay Eden member) and the Helper (Home member). A fourth
// subscriber is signed out.
//
// Before anything is subscribed or written it reads each token's
// memberships back from the server: the Manager must hold Stay Eden only, the
// Helper Home only, as members, and the signed-out client nothing; a swapped
// or repeated token fails there. Each of the three subscribers then opens a
// channel on Postgres changes for every Eden table and schema, plus a control
// channel on the same connection. Owner A creates, updates, moves to Done and
// archives one synthetic item in a SYNTHETIC project of each workspace, but
// only once every subscription is active (the server confirmed the Postgres
// change stream) or refused as not enabled for Realtime (round 5, Blocker).
// PASS needs every change made, every subscription active or so refused,
// none dropped, every control probe
// echoed through the listening period, and zero deliveries. A timeout,
// silence or a transport error fails. It prints subscriber names, channel
// states and counts only; tokens are never echoed, stored or logged (they
// expire within the hour). Exit 0 on PASS, 1 on FAIL, 2 on a usage problem.

import { createClient } from '@supabase/supabase-js';
import { promptHidden } from './lib/connect.mjs';
import { runRealtimeCheck } from './lib/realtime-core.mjs';

const url = (await promptHidden('Project URL (https://<ref>.supabase.co): ')).replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(url)) {
  console.error('Refused: the project URL must look like https://<ref>.supabase.co.');
  process.exit(2);
}
const key = await promptHidden('Publishable key (sb_publishable_…, hidden): ');
if (!key.startsWith('sb_publishable_')) {
  console.error('Refused: use the publishable key, never the secret key.');
  process.exit(2);
}
const seen = new Set();
const tokenFor = async (who) => {
  const t = await promptHidden(`${who}'s access token (hidden): `);
  if (t.split('.').length !== 3) {
    console.error(`Refused: that is not an access token for ${who} (docs/SETUP.md step 9.8 says where to copy it).`);
    process.exit(2);
  }
  if (seen.has(t)) {
    console.error(`Refused: the token for ${who} is one already given. Copy each from its own browser profile (docs/SETUP.md step 9.8).`);
    process.exit(2);
  }
  seen.add(t);
  return t;
};
const ownerToken = await tokenFor('Owner A');
const managerToken = await tokenFor('the Manager');
const helperToken = await tokenFor('the Helper');

const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const signedIn = (token) => createClient(url, key, { ...options, accessToken: async () => token });
const result = await runRealtimeCheck({
  stamp: new Date().toISOString(),
  clients: {
    owner: signedIn(ownerToken),
    subscribers: [
      { name: 'signed-out client', client: createClient(url, key, options) },
      { name: 'Manager', client: signedIn(managerToken) },
      { name: 'Helper', client: signedIn(helperToken) },
    ],
  },
});
for (const line of result.lines) console.log(line);
process.exit(result.ok ? 0 : 1);
