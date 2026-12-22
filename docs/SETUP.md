# Eden HQ setup · what Hank does

**Doing the setup now? Follow [HOSTED-SETUP.md](HOSTED-SETUP.md)**, which walks through one sitting in order. This page is the reference behind it. Pull request #3 is already merged without CI, so HOSTED-SETUP.md Part A replaces the "Before setup" section below.

Everything below is done by Hank, in his own accounts. Nothing here is automated, and no agent runs any of it. Keep every real value (project refs, keys, passwords, Google account addresses, the rosters, the project register) in the password manager, never in this repository, an issue or a PR. Placeholders look like `<this>`.

The order matters, because each step uses only what earlier steps created: the local guard, CI and a passing check, then merge pull request #3 → what you need, on `main` → Supabase project → Auth settings → migrations, then the Data API settings → Google OAuth → Netlify → hosted checks → connection strings → synthetic test accounts, the gate and the Realtime check → backups → restore drill on synthetic data → real users → first real project.

Until step 12, the production project holds **synthetic data only**: six test Google accounts and invented projects. That is what lets the Stage 1 restore drill open its copy (the spec allows opening only copies that hold synthetic data).

Spec of record: [SPEC.md](SPEC.md). Stage 1 notes and deviations: [STAGE1.md](STAGE1.md).

## Before setup: the local guard, CI, then merge pull request #3 on a passing check

Stage 1 (#2) is on `main`, but CI is not active yet: the agent's token cannot push workflow files, so #2 was merged with no check run. CI is activated on the open pull request #3 (the Stage 1 review round 4 fixes), and #3 is merged only once its check passes. Do this first, in your own clone of this repository (its `origin` is the main repository, so `gh` finds PR #3 there). Do not run `npm ci` or `npm test` here yet: step 0 does that on `main` after the merge. Nothing is pushed until step 4, and by then the guard is on.

1. Create your private deny-list outside the repository, one term per line (real addresses, family and staff names, property names, plan terms). Then in your shell profile, and in the open shell:

   ```sh
   export EDEN_DENYLIST_FILE="$HOME/<private folder>/eden-denylist.txt"
   ```

2. Check out the pull request and turn the guard on **before any push**:

   ```sh
   gh pr checkout 3
   git config core.hooksPath .githooks
   ```

   Every `git push` from this clone then runs `check:public` with the deny-list over exactly the commits that push sends, whichever branch is checked out. Reports name the file, commit and rule, never the matched text; a file whose name holds a deny-listed term is shown as `<file name withheld: deny-listed term>`. The hook needs only Node (no `npm ci`). Do the same two things (the export and `core.hooksPath`) in every later clone, before its first push.
3. Activate CI on the pull request's branch. GitHub refuses workflow files from the agent's token (it has no `workflow` scope), so this one commit is yours:

   ```sh
   mkdir -p .github/workflows
   git mv docs/ci/github-actions-ci.yml .github/workflows/ci.yml
   git commit -m "Activate CI"
   ```

4. Push it. The hook runs first and must print no finding; a finding stops the push, and nothing has left your machine.

   ```sh
   git push
   ```

   The branch lives on the agent's fork; `gh pr checkout` pushes back to it while the PR allows maintainer edits. If GitHub shows **Approve and run** on the PR (a fork's first workflow run), approve it.
5. Wait for the check, and confirm it ran on the head you pushed:

   ```sh
   gh pr checks 3 --watch
   git rev-parse HEAD
   gh pr view 3 --json headRefOid --jq .headRefOid
   ```

   The two SHAs must be equal, and `gh pr checks 3` must show `test` **pass**. The tests read the workflow wherever it is, so moving it does not break them (review round 4, Fix 1). CI runs every `check:public` rule except the deny-list over exactly the commits of the pull request or push (the event's base and head), all tests (it installs the PostgreSQL 17 client tools for the restore test) and a synthetic build with `check:dist`.
6. Require the check: GitHub → Settings → Branches → add a protection rule for `main`: require a pull request before merging, and require the status check `test` to pass (search for it by name; it exists once step 5 has run). From then on `main` takes no change whose head has not passed.
7. Merge #3 only while `gh pr checks 3` shows `test` passing on the PR's current head. If anyone pushes to the branch after step 5, the check must pass again on the new head before you merge.

Then continue at step 0, on `main`.

## 0. What you need

- A Supabase organization you own. Seats in it only for owners of **both** workspaces (Backup and restore in the spec).
- A Google Cloud project for Eden HQ (holds the OAuth client and the backup jobs), billing enabled, you as Owner.
- A Netlify account connected to GitHub.
- On your Mac: Node 22 or later, `git`, the Supabase CLI (`npx supabase@2` works), the `gcloud` CLI, and `age` (`brew install age`).
- The PostgreSQL client tools, **17 or later** (`psql`, `pg_dump`, `pg_restore`; the restore and the local tests drive them):

  ```sh
  brew install libpq
  echo 'export PATH="/opt/homebrew/opt/libpq/bin:$PATH"' >> ~/.zprofile && source ~/.zprofile
  psql --version          # must print 17 or later
  pg_restore --version    # must print 17 or later
  pg_dump --version       # must print 17 or later
  ```

  `npm run restore:apply` checks the versions itself and refuses older tools.
- Six Google accounts that hold nothing real, for the synthetic stage (step 9): for example new free accounts named `Eden Test 1` to `Eden Test 6`. Never a real person's account. Keep their sign-in details in the password manager.
- After the Stage 1 pull request is merged (the section above): a clean clone of this repository on `main`, with `EDEN_DENYLIST_FILE` set and `git config core.hooksPath .githooks` run in it, then `npm ci`, then `npm test` (it needs the client tools above).

## 1. Create the Supabase project

1. Supabase dashboard → New project, in your organization. Name `eden-hq`. Pick the region closest to Texas (for example `us-east-1` or `us-central`).
2. Generate the database password, save it in the password manager, and create the project.
3. Project Settings → API Keys: copy the **Project URL** (`https://<ref>.supabase.co`) and the **publishable key** (`sb_publishable_…`) into the password manager. Never copy the secret key anywhere except where step 10 says.
4. Start the private **project register** in the password manager, a CSV with this header and one line:

   ```text
   ref,publishable_key,purpose,state
   <ref>,<publishable key>,production,closed
   ```

## 2. Auth settings (dashboard)

1. Authentication → Sign In / Providers:
   - Turn **off** Email, Phone, Anonymous sign-ins and every other provider.
   - Leave **Allow new users to sign up** on: a first Google sign-in creates an identity, and only your roster grants access.
   - Google is configured in step 4.
2. Authentication → URL Configuration: leave until step 5 gives you the site host.
3. Realtime: nothing to turn on. Eden uses no Realtime channels.

The Data API settings come in step 3, after the migrations: the schema they expose does not exist until then.

## 3. Apply the migrations, then set the Data API

From a clean checkout of `main` on your Mac:

```sh
git switch main && git pull --ff-only
npx supabase@2 login
npx supabase@2 link --project-ref <ref>        # asks for the database password
npx supabase@2 db push                          # applies supabase/migrations/ in filename order
npx supabase@2 migration list                   # read-back: the four Stage 1 migrations applied
```

The read-back must list exactly these four versions, local and remote alike: `20261127000100` (foundation), `20261127000200` (operations), `20261128000100` (recorded names) and `20261128000200` (a posted update returns its entry).

`supabase/migrations/` is the only migration entry point. Then, in the dashboard:

1. Database → Extensions shows `pg_graphql` **off** (the first migration removes it), and Database → Publications → `supabase_realtime` lists **no** `eden` table.
2. Project Settings → Data API: **Exposed schemas** exactly `eden_api` (it exists now; remove `public` and `graphql_public`). **Extra search path** empty. Max rows 100. Save.

## 4. Google sign-in

In Google Cloud console, Eden HQ project:

1. APIs & Services → OAuth consent screen: app name `Eden HQ`, your support address, scopes `openid`, `email`, `profile` only. Audience: if External and in Testing, add the six test accounts (and later every real person) as test users.
2. Credentials → Create credentials → OAuth client ID → **Web application**, name `Eden HQ`.
   - Authorized JavaScript origins: the site origin from step 5 (`https://<site-host>`). Add it after step 5 if you don't know it yet.
   - Authorized redirect URIs: copy the callback shown in Supabase → Authentication → Providers → Google, normally `https://<ref>.supabase.co/auth/v1/callback`.
3. Save the **client ID and client secret** in the password manager (a replacement or drill project needs them).
4. Supabase → Authentication → Providers → Google: paste the client ID and secret, enable, save.

## 5. Netlify site

1. Netlify → Add new site → Import from Git → this repository. Branch `main`. Build command `npm run build`. Publish directory `dist`. (`netlify.toml` sets the same, the SPA fallback for `/auth/callback` and deep links, and security headers.)
2. Site configuration → Environment variables → add, scoped to **Builds** and the **Production** context only:
   - `VITE_SUPABASE_URL` = `https://<ref>.supabase.co`
   - `VITE_SUPABASE_PUBLISHABLE_KEY` = `sb_publishable_…`

   Nothing else. No secret key, database password, backup credential or Google client secret goes into Netlify. The build refuses any other `VITE_` variable and any key that is not publishable, and leaves no `dist/`.
3. Build & deploy → Deploy Previews: **None** (or leave previews without the two variables, so a preview can never reach production data).
4. Deploy, then note the site host (`<site-host>`, or your custom domain).
5. Back in Supabase → Authentication → URL Configuration: **Site URL** `https://<site-host>`, **Redirect URLs** exactly `https://<site-host>/auth/callback`.
6. Back in Google → the OAuth client → Authorized JavaScript origins: `https://<site-host>`.
7. Open the site's built script (view source → the `/assets/…js` file) and confirm it names your project ref.

For local development: copy `.env.example` to `.env.local`, fill the two values with a **separate development project**, and add `http://127.0.0.1:5173` and `http://127.0.0.1:5173/auth/callback` to that project's URL settings and a development OAuth client. `npm run dev` serves the app.

## 6. Hosted access checks (once, after step 5)

With the publishable key (it is public by design) and no user token:

```sh
K='<publishable key>'; U='https://<ref>.supabase.co'
curl -s "$U/rest/v1/rpc/my_workspaces" -X POST -H "apikey: $K" -H "Content-Profile: eden_api" -H 'Content-Type: application/json' -d '{}'
#   → a permission error, no rows
curl -s "$U/rest/v1/workspaces" -H "apikey: $K" -H "Accept-Profile: eden"
#   → refused: schema eden is not exposed
curl -s "$U/graphql/v1" -X POST -H "apikey: $K" -H 'Content-Type: application/json' -d '{"query":"{__schema{types{name}}}"}'
#   → an error or no eden types (pg_graphql is removed)
```

Record pass/fail in your setup notes (private).

## 7. CI and the local public-repository guard

Done before setup (the first section): the deny-list and `core.hooksPath` before the first push, CI activated on the pull request, `test` passing on its head, and `main` protected to require it. Check that both still hold: `git config core.hooksPath` prints `.githooks` in this clone, `echo "$EDEN_DENYLIST_FILE"` names your private file, and GitHub → Settings → Branches lists the `main` rule requiring `test`.

## 8. Connection strings for the operator scripts

`roster:*`, `access:*`, `restore:apply` and `restore:verify` prompt for a database connection string at a hidden prompt; they never echo, store or log it.

1. Supabase → Connect → **Session pooler** (IPv4, port 5432): `postgresql://postgres.<ref>:<password>@<pooler-host>:5432/postgres`.
2. Database Settings → SSL Configuration → download the CA certificate. Keep it outside the repository.
3. Append `?sslmode=verify-full&sslrootcert=<path to the certificate>` to the string. The scripts refuse a remote string without it.
4. Keep the full string in the password manager and paste it at the prompt.
5. **Never type the string, or the password, into a shell command.** zsh saves every command in `~/.zsh_history`. No step needs `psql` directly (`restore:verify` makes the per-owner checks of step 11.8). If you ever run it yourself, give it the host, user and TLS settings as connection options and no password; `-W` makes `psql` ask for the password at a hidden prompt:

   ```sh
   psql "host=<pooler-host> port=5432 dbname=postgres user=postgres.<ref> sslmode=verify-full sslrootcert=<path to the certificate>" -W -c "select 1"
   ```

## 9. Synthetic test accounts and opening the gate

The migrations seed the two workspaces (time zone `America/Chicago`) and create the access gate **closed**: until step 9.5 everyone, you included, sees no workspace. In this step only the six test accounts are enrolled; no real person signs in to Eden HQ until step 12.

1. Open the site and **Sign in with Google** once as each of the six test accounts, one account at a time: sign in, see "Ask Hank for workspace access", then **Sign out** before the next. (Several private windows open at once do not keep accounts apart: Chrome shares one Incognito session across all its Incognito windows, so a second sign-in replaces the first. Where two accounts must be signed in at once, step 9.8 uses separate browser profiles.)
2. `npm run roster:pending` lists each Auth account without access: UUID, Google subject and verified address. Check each address is one of the six test accounts. In Supabase → Authentication → Users, check there are exactly six users. Then write the **expected-accounts file** in the password manager, next to the synthetic roster: header `user_id,google_subject` and one line per test account with its UUID and Google subject from `roster:pending`, six lines in all. The drill checks every restored Auth user and identity against it (step 11): a copy holding anyone else is never opened.
3. Keep a **synthetic roster** CSV in the password manager, separate from the real roster you write in step 12. Header and shape (display names are invented):

   ```text
   workspace_kind,user_id,google_subject,role,display_name
   home_building,<test 1 uuid>,<subject>,owner,SYNTHETIC Owner A
   stay_eden_ops,<test 1 uuid>,<subject>,owner,SYNTHETIC Owner A
   … the same two lines for tests 2, 3 and 4 (Owners B, C, D) …
   stay_eden_ops,<test 5 uuid>,<subject>,member,SYNTHETIC Manager
   home_building,<test 6 uuid>,<subject>,member,SYNTHETIC Helper
   ```

4. Save it to a temporary file outside the repository and run:

   ```sh
   npm run roster:apply -- <roster file> --dry-run   # prints the changes, makes none
   npm run roster:apply -- <roster file>              # one transaction, or a refusal that changes nothing
   npm run roster:show                                # read-back
   ```

   The read-back must show Owners A to D plus the Helper as a member in Home building, Owners A to D plus the Manager as a member in Stay Eden operations, and nothing else. Delete the temporary file. Every later access change is: edit the roster, then `roster:apply`. Never edit membership rows by hand. A rerun with the same file reports "No change".
5. Open the gate with the register:

   ```sh
   npm run access:open -- <register file>
   ```

   It asks for this project's connection string, and for every other register entry that is not `deleted` it asks for that project's connection string and refuses unless its gate **reads back closed**. An unreachable project, or deleted keys alone, are not enough (spec review P0-2). Then mark the project `serving` in the register.
6. As Owner A on your phone, create a synthetic project and property (`SYNTHETIC Test build`, `SYNTHETIC Test cottage`) with a few tasks: one assigned to a member, one to an outside name, one to nobody. As the Manager, add an item to the property. These are what the drill restores.
7. Check: Owner A sees both workspaces, the Manager only Stay Eden, the Helper only Home building. To close everything at once: `npm run access:close`.
8. **Realtime acceptance check** (spec, Stage 1 acceptance, "Realtime"). It needs what steps 9.4 to 9.6 made: the memberships, the open gate and the two `SYNTHETIC` projects. The manager, a same-workspace member and a signed-out client each subscribe to Postgres changes on every Eden table; Owner A makes a synthetic change in each workspace; none of them may receive anything.
   1. Make three separate Chrome profiles, one per account: Chrome → the profile icon → **Add** → **Continue without an account**, named `Eden Owner A`, `Eden Manager` and `Eden Helper`. Private (Incognito) windows will not do: Chrome shares one Incognito session across all its Incognito windows, so the second sign-in would replace the first and two prompts would get the same account. In each profile, open the production site, **Sign in with Google** as that profile's account, and check the screen: Owner A sees both workspaces, the Manager only Stay Eden operations, the Helper only Home building. Then open the browser console (View → Developer → JavaScript Console) and copy that profile's access token:

      ```js
      copy(JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.endsWith('-auth-token')))).access_token)
      ```

      Paste each into the prompt below when asked, never into a file, a note or a chat. Keep all three profiles signed in until the command finishes. Tokens expire within the hour.
   2. Run, in your clone:

      ```sh
      npm run realtime:check
      ```

      It asks, at hidden prompts, for the project URL, the publishable key, then the three tokens (Owner A, Manager, Helper); it refuses a token given twice. Before it subscribes to or writes anything it reads each token's memberships back from the server: Owner A must own both workspaces, the Manager must be a member of Stay Eden only, the Helper a member of Home only, and the signed-out client must hold nothing. It then subscribes the signed-out client, the Manager and the Helper to every Eden table and schema, each with a control channel on the same connection, and checks each connection echoes a probe back. Each subscription asks the server to hold its answer until the Postgres change stream is running (up to 15 seconds), and nothing is written until every subscription is either `active` (the server confirmed the stream) or `refused` because the table is not enabled for Realtime. As Owner A it creates, updates, moves to Done and archives one `SYNTHETIC realtime check` item in a `SYNTHETIC` project of each workspace, and listens for 15 seconds, probing every connection every 5 seconds and at the end.
   3. The output must start with `PASS  subscribers are who they stand for` and end in `realtime:check PASSED`, with a `PASS` line for the synthetic changes in `home_building` and `stay_eden_ops`, and for each of the signed-out client, the Manager and the Helper a `PASS` line reading `0 changes delivered`, every channel `active` or `refused (RealtimeDisabledForConfiguration)`, and `connection echoed N of N probes`. `refused (RealtimeDisabledForConfiguration)` (the server refused the subscription because the table is not enabled for Realtime) is expected while no Eden table is in the publication. Zero deliveries counts only on a connection shown working and a change stream shown running, so these all fail the run:
      - `the Manager token holds …` or `the Helper token holds …`: a token from the wrong profile (swapped or repeated). Nothing was subscribed or written; copy the tokens again from the right profiles and rerun.
      - `not every Postgres subscription was active or refused before the changes: nothing was written`, with a subscriber line naming `joined but never confirmed by Postgres` (`pending`) or `with a service error` (`service error (…)`, for example `PostgresChangesSubscribeTimeout`): the change stream was not running, so silence would prove nothing. Nothing was written. Wait a few minutes and rerun; if it repeats, check the Supabase status page and Realtime logs.
      - `not answered by the server` (`timed out`, `no answer`, `transport error`, `closed`), `dropped while listening`, `control channel …` or `echoed k of N probes` with k below N: the Realtime connection did not work, so the run proves nothing. Check the network and rerun. `control channel denied` means Realtime → Settings → **Allow public access** is off: the control channel is a public broadcast channel carrying only a random probe, so turn it on (the default) for the check.
      - `changes delivered`: `npm run access:close`, check Database → Publications → `supabase_realtime` lists no `eden` table, and do not continue.

      Do not go on to step 10 until a run passes.
   4. Sign out in the three profiles, then remove them (Chrome → the profile icon → the profile's settings → **Delete**). Record pass or fail in your setup notes (private). The archived check items stay in their projects, archived; the drill restores them like any other row.

## 10. Recovery: the hosted daily backup

All in the Eden HQ Google Cloud project, as its Owner. Every grant is on the named resource only; no service account gets a project-level role. `<r>` is your region (for example `us-central1`), `<p>` the project ID, `<suffix>` a random string.

1. Enable services:

   ```sh
   gcloud services enable run.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com \
     storage.googleapis.com monitoring.googleapis.com logging.googleapis.com \
     cloudbuild.googleapis.com artifactregistry.googleapis.com
   ```

2. Buckets:

   ```sh
   gcloud storage buckets create gs://eden-hq-backups-<suffix> --location=<r> \
     --uniform-bucket-level-access --public-access-prevention --retention-period=30d
   gcloud storage buckets update gs://eden-hq-backups-<suffix> --lifecycle-file=<lifecycle file>
   gcloud storage buckets create gs://eden-hq-backup-status-<suffix> --location=<r> \
     --uniform-bucket-level-access --public-access-prevention
   ```

   The lifecycle file (kept outside the repository) deletes objects at 31 days: `{"rule":[{"action":{"type":"Delete"},"condition":{"age":31}}]}`.
3. Service accounts (no project roles):

   ```sh
   gcloud iam service-accounts create eden-backup
   gcloud iam service-accounts create eden-backup-watch
   gcloud iam service-accounts create eden-backup-scheduler
   ```

4. Secrets, created in the Console (Security → Secret Manager) so values never touch shell history:
   - `eden-db-url`: the **session pooler** string from step 8.1 **without** the `sslmode`/`sslrootcert` part (the worker adds verify-full itself).
   - `eden-storage-key`: the project's secret key (used from Stage 2; create it now).
   - `eden-superseded-db-urls`: first version is the single line `# none`.

   Then grant the worker access on each secret:

   ```sh
   for s in eden-db-url eden-storage-key eden-superseded-db-urls; do
     gcloud secrets add-iam-policy-binding "$s" \
       --member=serviceAccount:eden-backup@<p>.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
   done
   ```

5. Bucket grants:

   ```sh
   gcloud storage buckets add-iam-policy-binding gs://eden-hq-backups-<suffix> \
     --member=serviceAccount:eden-backup@<p>.iam.gserviceaccount.com --role=roles/storage.objectCreator
   gcloud storage buckets add-iam-policy-binding gs://eden-hq-backup-status-<suffix> \
     --member=serviceAccount:eden-backup@<p>.iam.gserviceaccount.com --role=roles/storage.objectUser
   gcloud storage buckets add-iam-policy-binding gs://eden-hq-backup-status-<suffix> \
     --member=serviceAccount:eden-backup-watch@<p>.iam.gserviceaccount.com --role=roles/storage.objectViewer
   ```

6. The `age` key pair, on your Mac: `age-keygen -o <temporary file>`. Put the whole file (the private key) in the password manager, note the printed `age1…` public key, then delete the temporary file.
7. Build the image (Cloud Build; its own build identity, separate from the runtime accounts that read secrets):

   ```sh
   gcloud artifacts repositories create eden --repository-format=docker --location=<r>
   git switch main && git pull --ff-only
   gcloud builds submit --config backup/cloudbuild.yaml \
     --substitutions _IMAGE=<r>-docker.pkg.dev/<p>/eden/eden-backup:$(git rev-parse --short HEAD)
   ```

   If the build cannot push, grant the Cloud Build service account `roles/artifactregistry.writer` on the `eden` repository only.
8. Deploy the two jobs. Write an env-vars file outside the repository (YAML) holding `EDEN_BACKUP_BUCKET`, `EDEN_STATUS_BUCKET`, `EDEN_AGE_RECIPIENT` (the `age1…` key) and `EDEN_DB_CA_PEM` (the full text of the Supabase CA certificate from step 8.2; it is public). Then, with the secret **version numbers** pinned (never `latest`):

   ```sh
   IMG=<r>-docker.pkg.dev/<p>/eden/eden-backup:<tag>
   gcloud run jobs deploy eden-backup --image "$IMG" --region <r> \
     --service-account eden-backup@<p>.iam.gserviceaccount.com \
     --set-secrets EDEN_DB_URL=eden-db-url:1,EDEN_SUPERSEDED_DB_URLS=eden-superseded-db-urls:1 \
     --env-vars-file <env vars file> --max-retries 0 --task-timeout 30m
   gcloud run jobs deploy eden-backup-watch --image "$IMG" --region <r> \
     --service-account eden-backup-watch@<p>.iam.gserviceaccount.com \
     --command node --args backup/watch.mjs \
     --set-env-vars EDEN_STATUS_BUCKET=eden-hq-backup-status-<suffix>,STALE_AFTER_HOURS=26 --max-retries 0
   for j in eden-backup eden-backup-watch; do
     gcloud run jobs add-iam-policy-binding "$j" --region <r> \
       --member=serviceAccount:eden-backup-scheduler@<p>.iam.gserviceaccount.com --role=roles/run.invoker
   done
   ```

9. Schedules (UTC, so runs are always 24 hours apart):

   ```sh
   gcloud scheduler jobs create http eden-backup-daily --location <r> --schedule "0 9 * * *" --time-zone Etc/UTC \
     --uri "https://run.googleapis.com/v2/projects/<p>/locations/<r>/jobs/eden-backup:run" --http-method POST \
     --oauth-service-account-email eden-backup-scheduler@<p>.iam.gserviceaccount.com \
     --oauth-token-scope https://www.googleapis.com/auth/cloud-platform
   gcloud scheduler jobs create http eden-backup-watch-hourly --location <r> --schedule "15 * * * *" --time-zone Etc/UTC \
     --uri "https://run.googleapis.com/v2/projects/<p>/locations/<r>/jobs/eden-backup-watch:run" --http-method POST \
     --oauth-service-account-email eden-backup-scheduler@<p>.iam.gserviceaccount.com \
     --oauth-token-scope https://www.googleapis.com/auth/cloud-platform
   ```

   The job names are written out, never built from a shell variable: in zsh, `$job:run` reads `:r` as a modifier and gives `…/jobs/eden-backupun`. Check both targets: `gcloud scheduler jobs describe eden-backup-daily --location <r> --format='value(httpTarget.uri)'` must end in `/jobs/eden-backup:run`, and `eden-backup-watch-hourly` in `/jobs/eden-backup-watch:run`.

10. Alerts. Create an email notification channel to yourself (Monitoring → Alerting → Edit notification channels), then two log-based metrics:

    ```sh
    gcloud logging metrics create eden_backup_alerts \
      --log-filter='resource.type="cloud_run_job" AND (jsonPayload.message="eden_backup_stale" OR jsonPayload.message="eden_superseded_was_open")'
    gcloud logging metrics create eden_backup_watch_ok \
      --log-filter='resource.type="cloud_run_job" AND jsonPayload.message="eden_backup_watch_ok"'
    ```

    Run `eden-backup-watch` once by hand (`gcloud run jobs execute eden-backup-watch --region <r>`) so the heartbeat metric exists, then create three alert policies in Monitoring → Alerting, each to your channel:
    1. `logging/user/eden_backup_alerts` above 0 (stale backup or a superseded project found open).
    2. Cloud Run Job → Completed execution count (`run.googleapis.com/job/completed_execution_count`), filter `result = failed`, jobs `eden-backup` and `eden-backup-watch` (and the Stage 2 rehearsal job when it exists), above 0.
    3. Metric absence: `logging/user/eden_backup_watch_ok` absent for 3 hours.
11. A status monitor, if you want one: only Cloud Run Viewer, Monitoring Viewer, and Storage Object Viewer on the **status** bucket.

**Acceptance (Stage 1 scheduled backup).** With your Mac off, two consecutive `eden-backup-daily` runs each write a set ending in `sets/<timestamp>/COMPLETE`; `status/latest.json` then shows the second set's recovery point. `eden-backup` cannot read, list, overwrite or delete objects in the backup bucket (try `gcloud storage ls` impersonating it: refused). Running the watch with `STALE_AFTER_HOURS=1` emails the stale alert (set it back to 26); pausing `eden-backup-watch-hourly` for 3 hours emails the heartbeat alert (resume it).

## 11. Restore drill (synthetic data, before any real person)

This is the **initial** drill, run once before step 12. It restores a set taken while production held only the step 9 test accounts and synthetic projects, so its copy may be opened. At most one Eden project serves app users at any time, so production is closed while the drill copy is open, and reopened afterwards.

Once step 12 has enrolled real people, every later drill (quarterly, and after any change to the backup job) follows step 14 instead, from its first step. Never run step 11.2 then: it would apply the synthetic roster to production and revoke the real people. The six-account and four-owner checks below hold only for this initial drill.

*Before the drill: the snapshot, then the changes it must not contain.*

1. Wait for a set that ends in `sets/<timestamp>/COMPLETE` (step 10), taken after step 9.6. A set holds **every** Auth user and identity, including a Google account that signed in once and has no membership, so `roster:show` (memberships only) is not proof of who is in it. Before the set's time, Supabase → Authentication → Users on production must list exactly the six test accounts. The drill then proves it on the restored copy itself (steps 7 and 12, against the step 9.2 expected-accounts file) and keeps the copy closed on any difference.
2. Then, in the synthetic roster, downgrade Owner C to `member` in `stay_eden_ops` and delete the Helper's `home_building` line. Apply it to production (`roster:apply`, `roster:show`). These changes are newer than the set: the drill must bring them back from the roster, not from the restored rows.

*Restore, gate closed.*

3. Create a new, isolated Supabase project `eden-hq-drill` in your organization (no Netlify site points at it). Add it to the register: `<drill ref>,<drill publishable key>,drill,closed`.
4. Download the set (`gcloud storage cp -r gs://eden-hq-backups-<suffix>/sets/<timestamp> <private folder>`) and decrypt each file on your Mac into one folder outside the repository: `age -d -i <private key file> eden.dump.age > eden.dump`, and the same for `auth.dump`, `migrations.dump`, `roles.sql` and `manifest.json`. Then copy the set's `COMPLETE` marker into that folder as it is (it is not encrypted): `cp <private folder>/<timestamp>/COMPLETE <decrypted set folder>/COMPLETE`. The worker writes it last, naming the manifest it certifies; `restore:apply` and `restore:verify` refuse a folder without it, or with a marker for a different manifest, before they connect to anything. A set with no `COMPLETE` was never finished: choose an earlier timestamp.
5. Restore into the drill with its session-pooler string (step 8 form), taken from the drill's own password-manager entry, and the register saved to a temporary file outside the repository:

   ```sh
   npm run restore:apply -- <decrypted set folder> --register <register file>
   ```

   It checks the `COMPLETE` marker against the manifest, every file against the manifest (present, recorded size and hash) and the client tools (17 or later). Before its first change it refuses unless the connection string's project ref is the register's entry for a **closed** `drill`, `rehearsal` or `replacement` project (never `production`, and never a project the register marks serving or deleted), and unless that database is new: no Eden schemas or roles, no Auth users or identities, no Storage buckets or objects, no migration ledger and no application tables. A refusal names counts and schema names only and changes nothing: check you pasted the drill's string, not another project's. Then it runs each step (remove GraphQL, Eden roles, Auth rows, Eden schemas and rows, the membership helper's owner, the migration ledger) and **stops at the first error**. On a failure it names the step: delete the drill project and start again (rerun with `--show-errors` to see the tool's message on your terminal only). The access gate arrives **closed**: its data is never in a set.
6. Authentication → Users on the drill: sign out every user (sets hold no sessions, so there should be none).
7. With the drill's string, and the expected-accounts file saved to a temporary file outside the repository:

   ```sh
   npm run restore:verify -- <decrypted set folder> --expected-accounts <expected-accounts file>
   ```

   Every line must read PASS: the `COMPLETE` marker, the set files, migrations, the table list, every row count, Auth counts, the closed gate, row-level security on every Eden table, the membership helper owned by its own role, the restored grants and policies, **the closed gate holds for every restored owner** (`4 owners × 2 workspaces, is_member false, no workspace listed`: with each restored owner's ID as the request's `auth.uid()`, `eden_private.is_member` is false for both workspaces and `my_workspaces` lists nothing), and **Auth users and identities are exactly the expected test accounts**. It prints names and counts only, never values. If that last line fails, the set holds someone who is not a test account: treat it as real data, stop after step 8 and never open the copy.
8. Confirm the gate holds before the roster is reapplied or the copy opens (spec, "Restore and cutover", step 4). Over the direct connection, step 11.7's `the closed gate holds for every restored owner` line already checked every restored owner against both workspaces; it must read PASS with `4 owners × 2 workspaces`. Then the signed-out requests: set the drill's Data API **Exposed schemas** to exactly `eden_api`, and with the drill's URL and publishable key (no user token):

   ```sh
   K='<drill publishable key>'; U='https://<drill ref>.supabase.co'
   curl -s "$U/rest/v1/rpc/my_workspaces" -X POST -H "apikey: $K" -H "Content-Profile: eden_api" -H 'Content-Type: application/json' -d '{}'
   #   → a permission error, no rows
   curl -s "$U/rest/v1/workspaces" -H "apikey: $K" -H "Accept-Profile: eden"
   #   → refused: schema eden is not exposed
   curl -s "$U/graphql/v1" -X POST -H "apikey: $K" -H 'Content-Type: application/json' -d '{"query":"{__schema{types{name}}}"}'
   #   → an error or no eden types (pg_graphql was removed by restore:apply)
   curl -s "$U/storage/v1/bucket" -H "apikey: $K"
   #   → [] : a signed-out caller sees no bucket
   curl -s -o /dev/null -w '%{http_code}\n' "$U/storage/v1/object/receipts/SYNTHETIC-probe" -H "apikey: $K"
   #   → 400 or 404, never 200: an anonymous Storage download returns no file
   curl -s -o /dev/null -w '%{http_code}\n' "$U/storage/v1/object/public/receipts/SYNTHETIC-probe"
   #   → 400 or 404, never 200: no public file either
   ```

   Any other answer (rows, an `eden` type, a bucket, a 200): `access:close` on the drill, delete its keys and project as in step 11.14, and do not continue.

   If step 11.7 found an account that is not a test account, stop here: `access:close` on the drill, delete keys and project as in step 11.14, and never open the copy.

*Close production, reach the drill, apply the current roster, open.*

9. Close production for the drill: `npm run access:close` with production's string; it reads the gate back closed. Then mark production `closed` in the register. The test accounts now see no workspace on the production site.
10. Point a local app at the drill only:
    - Drill → Authentication → Providers → Google: the same client ID and secret (step 4.3); every other provider off. URL Configuration: Site URL `http://127.0.0.1:5173`, Redirect URLs `http://127.0.0.1:5173/auth/callback`.
    - Google → the OAuth client: add the redirect URI `https://<drill ref>.supabase.co/auth/v1/callback` and the JavaScript origin `http://127.0.0.1:5173`.
    - In your checkout: `.env.local` with `VITE_SUPABASE_URL=https://<drill ref>.supabase.co` and the drill's publishable key, then `npm run dev`.
11. Roster, from the **current** synthetic roster (never the restored rows): `npm run roster:apply -- <roster file> --dry-run`, then for real, then `npm run roster:show`. It must show Owner C as a member in Stay Eden and no Helper in Home building.
12. `npm run access:open -- <register file> --synthetic-data --expected-accounts <expected-accounts file>` with the drill's string. It refuses unless production (and every other entry not `deleted`) reads back closed, and unless the drill's Auth users and identities are still exactly the six test accounts. Mark the drill `serving` while it is open. Delete the temporary expected-accounts file.
13. Check at `http://127.0.0.1:5173`, one account at a time with **Sign out** between (or one browser profile per account, as in step 9.8; never several private windows, which share one session): Owner C sees Stay Eden as a member (no New property, no Archive) and Home building as an owner; the Helper sees "Ask Hank for workspace access"; the Manager sees only Stay Eden; Owner A sees the restored synthetic project and property. Record pass or fail for each.

*Exit (pass, fail or abandoned), then reopen production.*

14. `npm run access:close` with the drill's string (it reads back closed); Drill → Project Settings → API Keys: delete its publishable and secret keys; delete the drill project; mark it `deleted` in the register. In Google, remove the drill callback and the `127.0.0.1` origin from the OAuth client, and clear the drill values from `.env.local`.
15. Reopen production: `npm run access:open -- <register file>` with production's string. It skips the `deleted` drill and refuses if any other entry does not read back closed. Mark production `serving`. Sign in through the production site as Owner A and check one workspace.

Record the recovery point, elapsed time, register changes and pass/fail in your private recovery log.

## 12. Real users

Only after the drill passes. From here on production holds real data, so every later drill follows step 14 and never opens its copy.

1. Ask each real person (the four owners and the cleaning manager) to open the site and **Sign in with Google** once. Each sees "Ask Hank for workspace access".
2. `npm run roster:pending` lists them: check each address is who you expect.
3. Write the **real roster** in the password manager (the shape in step 9.3, real names): an `owner` line in **both** workspaces for each of the four owners, and one `member` line in `stay_eden_ops` for the manager. Leave out every test account: `roster:apply` then revokes them.
4. `roster:apply -- <roster file> --dry-run`, then for real, then `roster:show`. The read-back must show four owners in Home building, the same four owners plus the manager as the only member in Stay Eden operations, the test accounts only as revoked rows, and nothing else. Its last line must read `people with an owner row, current or revoked: 8` (the four test owners, now revoked, and the four real owners). Record that line and the date in your private recovery log, and do the same after every later `roster:apply`: step 14.3 compares a restored copy with it.
5. As an owner, archive the synthetic project and property (**Archive project** on each). Keep the synthetic roster in the password manager; production never takes it again.
6. Rehearse the real-data drill once: run step 14 on the first set that ends in `COMPLETE` after step 12.4 (the next daily run). Step 11 rehearsed the synthetic path; this covers the path every later drill takes, with the rosters swapped.

## 13. First real project

Sign in, open Home building, **New project**, and type in the first tasks from your build plan by hand. Leave dates and assignees empty where unknown. A typo in a project's name is fixed with **Edit project** (owners only).

## 14. Later restore drills (real data: never opened)

Every drill after step 12: the rehearsal in step 12.6, then quarterly, and after any change to the backup job. The set holds real people and real work, so the copy is **never opened**: no roster is applied to it, its gate stays closed, no app points at it, and it is deleted at the end. Production keeps serving throughout: do not close it, change its roster or open anything. Do not use step 11's six-account or four-owner checks: the set now holds every account that ever signed in, and the roster keeps the test accounts as revoked rows.

1. Wait for the newest set that ends in `sets/<timestamp>/COMPLETE` (step 10).
2. Restore it, gate closed, exactly as steps 11.3 to 11.6: create a new, isolated `eden-hq-drill` project and add it to the register as `<drill ref>,<drill publishable key>,drill,closed`; download and decrypt the set with its `COMPLETE` marker into one folder outside the repository; then, with the drill's session-pooler string and the register saved to a temporary file outside the repository:

   ```sh
   npm run restore:apply -- <decrypted set folder> --register <register file>
   ```

   Then Authentication → Users on the drill: sign out every user.
3. Verify the complete set and every restored owner, with the drill's string and no expected-accounts file:

   ```sh
   npm run restore:verify -- <decrypted set folder>
   ```

   Every check must read PASS. The run then prints `restore:verify PASSED` and, as its last line, the note starting `NOTE  who is in the copy was not checked`. That note is expected here: no test-account list applies to a real set, and this copy is never opened. The checks are the `COMPLETE` marker, the set files, migrations, the table list, every row count against the manifest (including every membership row, current and revoked), Auth counts, the closed gate, row-level security, the membership helper's owner, the restored grants and policies, and **the closed gate holds for every restored owner**: every person with an owner row in either workspace, current or revoked, as the request's `auth.uid()`, is no member of either workspace and lists nothing.

   Its count is the number of people who had at least one owner row in either workspace at the set's recovery point, current or revoked, each person counted once. It is not everyone who has ever been an owner. Removing an owner's line keeps a revoked owner row, so that person is still counted. Changing an owner's role to `member` replaces the role, so a person who is a member in both workspaces is no longer counted. `npm run roster:show` prints this number on its last line, `people with an owner row, current or revoked: N`, and your recovery log holds it from every roster change (step 12.4). Compare the drill's count with the N recorded at the last roster change before the set's timestamp. If the roster has not changed since that time, `npm run roster:show` with production's string prints the same N; it only reads. For example, it is `8 owners × 2 workspaces, is_member false, no workspace listed` right after step 12: the four test owners, now revoked, and the four real owners. If one real owner then becomes a member in Stay Eden, it stays 8; if the same person also becomes a member in Home building, it is 7. A different count from the recorded N, or any FAIL, fails the drill: go to step 5, and record it.
4. The signed-out checks of step 11.8, against the closed copy: set the drill's Data API **Exposed schemas** to exactly `eden_api`, then with the drill's URL and publishable key (no user token):

   ```sh
   K='<drill publishable key>'; U='https://<drill ref>.supabase.co'
   curl -s "$U/rest/v1/rpc/my_workspaces" -X POST -H "apikey: $K" -H "Content-Profile: eden_api" -H 'Content-Type: application/json' -d '{}'
   #   → a permission error, no rows
   curl -s "$U/rest/v1/workspaces" -H "apikey: $K" -H "Accept-Profile: eden"
   #   → refused: schema eden is not exposed
   curl -s "$U/graphql/v1" -X POST -H "apikey: $K" -H 'Content-Type: application/json' -d '{"query":"{__schema{types{name}}}"}'
   #   → an error or no eden types
   curl -s "$U/storage/v1/bucket" -H "apikey: $K"
   #   → []
   curl -s -o /dev/null -w '%{http_code}\n' "$U/storage/v1/object/receipts/SYNTHETIC-probe" -H "apikey: $K"
   #   → 400 or 404, never 200
   curl -s -o /dev/null -w '%{http_code}\n' "$U/storage/v1/object/public/receipts/SYNTHETIC-probe"
   #   → 400 or 404, never 200
   ```

   Any other answer fails the drill: go straight to step 5.
5. Tear down the closed copy (pass, fail or abandoned): `npm run access:close` with the drill's string (it reads back closed); Drill → Project Settings → API Keys: delete its publishable and secret keys; delete the drill project; mark it `deleted` in the register. Delete the decrypted set folder and the temporary register file.

Record the recovery point, elapsed time, register changes and pass/fail in your private recovery log.
