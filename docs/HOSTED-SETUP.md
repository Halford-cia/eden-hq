# Eden HQ · put Stage 1 live in one sitting

For Hank. Work top to bottom. Every step says what to **do**, what you should **see** and how to **undo** it. If you do not see what the step says, stop there: nothing later repairs an earlier step.

[SETUP.md](SETUP.md) is the reference behind this page: the reasons, the failure messages and the quarterly drill. Where the two differ, SETUP.md wins, with one exception. Its "Before setup" section activates CI on pull request #3, and #3 is already merged without it. **Part A below replaces that section.**

**The emergency stop, from step 18 on:** `npm run access:close`, then paste the production connection string. Everyone, owners included, sees no workspace from their next request. No data is lost. `access:open` (step 18) reverses it.

## Before you sit down

**Tags.** **[LOGIN: x]** means you must be signed in to x. **[COSTS MONEY]** means the step starts, or can start, a charge.

**What it costs.** Prices were read on the vendors' pages on 2026-12-22. Check them again when you sign up.

| Item | Cost | Steps |
| --- | --- | --- |
| Supabase Free | $0. Two active projects at most. Pauses after a week of low activity. No Supabase backups | 6 |
| Supabase Pro (decision D1) | $25 a month, which covers one small project. Each extra project, a later drill copy included, is about $10 a month, charged for the time it exists | 34 |
| Netlify Free | $0. 300 credits a month; a production deploy uses 15, so about 20 merges to `main` a month. The limit is hard | 11 |
| Google Cloud | Needs a billing account with a card. Expected use is cents: two schedules (3 free per billing account), three secret versions (6 free), short jobs inside the free allowance, a little storage. Alert policies become chargeable no sooner than September 2027, about $1 a month for the three | 24 to 28 |

The free allowances are shared by everything on the same billing account.

**Have ready.**

- The password manager, open. Every value below in `<angle brackets>` lives there and never in this repository, an issue, a chat or a shell command.
- A private folder outside the repository for temporary files.
- Six Google accounts that hold nothing real, `Eden Test 1` to `Eden Test 6`. Creating them can ask for a phone number, so do it the day before.
- On the Mac: Node 22 or later, `git`, `gh`, `gcloud`, `age` and the PostgreSQL client tools 17 or later. `psql --version`, `pg_dump --version` and `pg_restore --version` must each print 17 or later ([SETUP.md §0](SETUP.md#0-what-you-need) has the install commands).
- Your phone.
- The four owners and the cleaning manager able to sign in once near the end (step 33). Anyone who is away is added later with one roster edit.

**What cannot fit in one sitting.** Three checks need time to pass: two nightly backups in a row, the 3-hour missing-heartbeat alert, and the first drill on real data. They are Part K.

**Safe places to stop.** After Part A, C, D, F or H. Only test accounts exist until Part J, so stopping leaves nothing exposed. Do not stop inside Part I: production is closed during it.

---

## Part A · Turn on CI

### 1. Clone and turn on the private guard · [LOGIN: GitHub]

**Do.** Write your private deny-list, one term per line (real addresses, family and staff names, property names, plan terms), in a file outside the repository. Add this line to `~/.zshrc` and run it in the open shell too:

```sh
export EDEN_DENYLIST_FILE="$HOME/<private folder>/eden-denylist.txt"
```

Then:

```sh
gh auth status
gh repo clone Halford-cia/eden-hq && cd eden-hq
git config core.hooksPath .githooks
```

**See.** `git config core.hooksPath` prints `.githooks`. `ls "$EDEN_DENYLIST_FILE"` prints your file.

**Undo.** `git config --unset core.hooksPath`; delete the clone.

### 2. Run the tests once on the Mac

**Do.**

```sh
npm ci
npm test
```

**See.** Three groups pass with no failure: 99 database tests (plus 3 marked todo), 102 screen tests, 158 script tests. No network, Docker or hosted project is used.

**Undo.** Nothing to undo.

### 3. Activate CI · [LOGIN: GitHub]

The agent's GitHub token may not push workflow files, so this commit is yours.

**Do.**

```sh
git switch main && git pull --ff-only
git switch -c ci/activate
mkdir -p .github/workflows
git mv docs/ci/github-actions-ci.yml .github/workflows/ci.yml
git commit -m "Activate CI"
git push -u origin ci/activate
gh pr create --title "Activate CI" --body "Moves the reviewed workflow into place."
gh pr checks --watch
```

**See.** The push first prints `check:public passed: 1 outgoing commit(s) reviewed, deny-list applied.` The check named `test` then ends in **pass**. These two print the same SHA:

```sh
git rev-parse HEAD
gh pr view --json headRefOid --jq .headRefOid
```

If the push is refused with a message about the `workflow` scope, run `gh auth refresh -h github.com -s workflow` and push again. If `gh pr checks` says no checks are reported yet, wait a few seconds and run it again. This is the workflow's first run anywhere: if `test` fails, do not merge. Send the run's link to Claude and stop.

**Undo.** `gh pr close ci/activate --delete-branch`.

### 4. Require the check, then merge · [LOGIN: GitHub]

**Do.** GitHub → the repository → Settings → Branches → add a branch protection rule for `main`. Tick **Require a pull request before merging** (and untick **Require approvals** under it: you cannot approve your own pull request). Tick **Require status checks to pass before merging**, search for `test` and select it. Save. Then merge the pull request on GitHub and run `git switch main && git pull --ff-only`.

**See.** Settings → Branches lists the `main` rule with `test`. The Actions tab shows a second `ci` run on `main`, passing. `ls .github/workflows` prints `ci.yml`.

Any pull request opened before this one has no check yet. Close and reopen it, press **Approve and run** if GitHub asks, and wait for `test`.

**Undo.** Delete the rule in Settings → Branches. To take CI out again, open a pull request that moves the file back.

---

## Part B · The database

### 5. Start the project register

**Do.** In the password manager, create a note called "Eden project register" with this header. You add the first line in step 6.

```text
ref,publishable_key,purpose,state
```

**See.** The note, with one line.

**Undo.** Delete the note.

### 6. Create the Supabase project · [LOGIN: Supabase]

Only owners of **both** workspaces may hold a seat in this Supabase organization: a seat can read every table from the dashboard. If your existing organization has anyone else in it, create a new one for Eden.

**Do.** Supabase → New project. Name `eden-hq`, a US region near Texas, generate the database password and save it in the password manager. The Free plan is enough for this sitting (decision D1). **[COSTS MONEY]** only if the organization is already on a paid plan: the new project is then billed from this moment.

When it is ready: Project Settings → API Keys. Copy the **Project URL** and the **publishable key** into the password manager and add the register line:

```text
<ref>,<publishable key>,production,closed
```

**See.** The project dashboard reports the project healthy. The URL reads `https://<ref>.supabase.co` and the key starts with `sb_publishable_`.

**Undo.** Project Settings → General → Delete project. Mark the register line `deleted`.

### 7. Turn off every sign-in except Google · [LOGIN: Supabase]

**Do.** Authentication → Sign In / Providers. Turn off Email, Phone, Anonymous sign-ins and anything else that is on. Leave **Allow new users to sign up** on: a first sign-in creates an identity, and only your roster gives access.

**See.** Every provider shows disabled. Google comes on in step 10.

**Undo.** Turn a provider back on. Nothing depends on them.

### 8. Apply the migrations · [LOGIN: Supabase]

**Do.** In the clone, on `main`:

```sh
npx supabase@2 login
npx supabase@2 link --project-ref <ref>
npx supabase@2 db push
npx supabase@2 migration list
```

`link` asks for the database password at a prompt.

**See.** `migration list` shows exactly these four, local and remote alike: `20261127000100`, `20261127000200`, `20261128000100`, `20261128000200`. In the dashboard, Database → Extensions shows `pg_graphql` off, and Database → Publications → `supabase_realtime` lists no `eden` table.

**Undo.** There is no down migration. While the project holds no real data, delete it and start again at step 6.

### 9. Expose one schema only · [LOGIN: Supabase]

**Do.** Project Settings → Data API. **Exposed schemas**: exactly `eden_api` (remove `public` and `graphql_public`). **Extra search path**: empty. **Max rows**: 100. Save.

**See.** After a page reload, `eden_api` is the only exposed schema.

**Undo.** Edit the same fields. Removing `eden_api` takes the whole app offline.

---

## Part C · Google sign-in and the site

### 10. Create the Google sign-in client · [LOGIN: Google Cloud] [LOGIN: Supabase]

**Do.**

1. Google Cloud console → create a project for Eden HQ, or pick the one you set aside. No billing is needed yet.
2. APIs & Services → OAuth consent screen. App name `Eden HQ`, your support address, scopes `openid`, `email` and `profile` only. If the audience is External and in Testing, add the six test accounts as test users.
3. Credentials → Create credentials → OAuth client ID → **Web application**, name `Eden HQ`. Authorized redirect URI: copy the callback shown in Supabase → Authentication → Providers → Google (`https://<ref>.supabase.co/auth/v1/callback`). Leave the JavaScript origins empty until step 12.
4. Save the client ID and client secret in the password manager.
5. Supabase → Authentication → Providers → Google. Paste both, enable, save.

**See.** Google is the only enabled provider in Supabase.

**Undo.** Disable Google in Supabase, then delete the OAuth client in Google Cloud.

### 11. Create the Netlify site · [LOGIN: Netlify] [COSTS MONEY: only on a paid plan]

**Do.**

1. Netlify → Add new site → Import from Git → this repository. Branch `main`, build command `npm run build`, publish directory `dist`.
2. Before the first deploy, or in Site configuration → Environment variables, add exactly two variables, scope **Builds**, context **Production** only:
   - `VITE_SUPABASE_URL` = `https://<ref>.supabase.co`
   - `VITE_SUPABASE_PUBLISHABLE_KEY` = the publishable key
3. Build & deploy → Deploy Previews: **None**.
4. Deploy. If a first build ran before the variables were set, it failed on purpose. Use Deploys → Trigger deploy.

**See.** The deploy is published. `https://<site-host>` shows **Eden HQ** and a **Sign in with Google** button. In the browser, view source, open the `/assets/….js` file and find your `<ref>` in it.

**Undo.** Site configuration → Delete site. To take back one bad deploy: Deploys → an earlier one → **Publish deploy**.

### 12. Join the three together · [LOGIN: Supabase] [LOGIN: Google Cloud]

**Do.**

1. Supabase → Authentication → URL Configuration. **Site URL** `https://<site-host>`. **Redirect URLs** exactly `https://<site-host>/auth/callback`.
2. Google Cloud → the OAuth client → Authorized JavaScript origins: `https://<site-host>`.

**See.** Sign in on the site as `Eden Test 1`. You return to the site and read "Ask Hank for workspace access." That is correct: nobody has access yet. Press **Sign out**. A Google `redirect_uri_mismatch` page means the callback in step 10.3 is not an exact copy.

**Undo.** Clear the two fields. Delete the test user in Supabase → Authentication → Users.

---

## Part D · Hosted access checks

### 13. Ask as a stranger

**Do.** The publishable key is public by design, so it may be typed here.

```sh
K='<publishable key>'; U='https://<ref>.supabase.co'
curl -s "$U/rest/v1/rpc/my_workspaces" -X POST -H "apikey: $K" -H "Content-Profile: eden_api" -H 'Content-Type: application/json' -d '{}'
curl -s "$U/rest/v1/workspaces" -H "apikey: $K" -H "Accept-Profile: eden"
curl -s "$U/graphql/v1" -X POST -H "apikey: $K" -H 'Content-Type: application/json' -d '{"query":"{__schema{types{name}}}"}'
```

**See.** In order: a permission error with no rows; a refusal because schema `eden` is not exposed; an error, or an answer with no `eden` type. Record pass or fail in your private notes.

Any row, or any `eden` type: stop and recheck step 9.

**Undo.** Nothing to undo. These only read.

### 14. Prepare the connection string · [LOGIN: Supabase]

**Do.**

1. Supabase → Connect → **Session pooler**, port 5432. Copy the string.
2. Database Settings → SSL Configuration → download the CA certificate into the private folder.
3. In the password manager, put your database password into the string and add `?sslmode=verify-full&sslrootcert=<path to the certificate>` to the end.

Paste this string only at the hidden prompts of the commands below. Never type it, or the password, into a shell command: zsh saves every command you type.

Check it, and see the accounts waiting for access:

```sh
npm run roster:pending
```

**See.** One line for `Eden Test 1`, with its UUID, Google subject and address. "a remote connection must end with …" means the ending is missing.

**Undo.** Database Settings → Reset database password makes every copy of the string useless. After Part H, also update the `eden-db-url` secret.

---

## Part E · Test accounts, and opening the gate

No real person signs in until Part J.

### 15. Sign in once as each test account · [LOGIN: Google, six test accounts]

**Do.** On the site, one account at a time: **Sign in with Google**, read the message, **Sign out**, then the next. Do not use several private windows at once: Chrome shares one session between them.

Then run `npm run roster:pending`.

**See.** Each account read "Ask Hank for workspace access." `roster:pending` lists exactly six accounts, and so does Supabase → Authentication → Users.

**Undo.** Delete the user in Supabase → Authentication → Users.

### 16. Write two private files

**Do.** In the password manager, from the `roster:pending` output:

- the **expected-accounts file**: this header and six lines.

  ```text
  user_id,google_subject
  ```

- the **synthetic roster**: tests 1 to 4 as owners of both workspaces, test 5 the manager, test 6 the helper. Ten lines under the header.

  ```text
  workspace_kind,user_id,google_subject,role,display_name
  home_building,<test 1 uuid>,<subject>,owner,SYNTHETIC Owner A
  stay_eden_ops,<test 1 uuid>,<subject>,owner,SYNTHETIC Owner A
  … the same two lines for tests 2, 3 and 4 (Owners B, C, D) …
  stay_eden_ops,<test 5 uuid>,<subject>,member,SYNTHETIC Manager
  home_building,<test 6 uuid>,<subject>,member,SYNTHETIC Helper
  ```

**See.** Six lines and ten lines, not counting headers.

**Undo.** Delete the notes.

### 17. Apply the roster

**Do.** Save the roster to a temporary file in the private folder.

```sh
npm run roster:apply -- <roster file> --dry-run
npm run roster:apply -- <roster file>
npm run roster:show
```

**See.** The dry run lists the additions and changes nothing. `roster:show` then lists Owners A to D and the Helper in Home building, and Owners A to D and the Manager in Stay Eden operations. Nobody else. Delete the temporary file.

**Undo.** Remove a line from the roster and apply it again: that access ends on the person's next request. Never edit membership rows by hand.

### 18. Open the gate

**Do.** Save the register to a temporary file.

```sh
npm run access:open -- <register file>
```

**See.** `Gate open for <ref>. Mark it "serving" in the project register now.` Do that: the state changes from `closed` to `serving`.

**Undo.** `npm run access:close`. It answers `Gate closed and read back closed`.

### 19. Make the sample work and check who sees what

**Do.** On your phone, as Owner A:

1. Home building → New project `SYNTHETIC Test build`. Add three tasks: one assigned to the Helper, one to an outside name you add in the picker, one to nobody.
2. Switch to Stay Eden operations → New property `SYNTHETIC Test cottage`.

Then sign in as the Manager and add an item to the cottage. Then sign in as the Helper and look. While you are the Helper, copy the address of `SYNTHETIC Test build` from the address bar; then sign in as the Manager again and open that address.

**See.**

| Account | Sees |
| --- | --- |
| Owner A | A choice of two workspaces |
| Manager | Stay Eden operations only. The Home address gives "Not available" |
| Helper | Home building only |

If the Manager sees anything of Home building, run `access:close` and stop.

**Undo.** As Owner A, **Archive project** and **Archive property**. Nothing is ever deleted from the app.

---

## Part F · The checks that need two people

Make three separate Chrome **profiles**, not private windows: Chrome → the profile icon → **Add** → **Continue without an account**. Name them `Eden Owner A`, `Eden Manager` and `Eden Helper`, and sign in to the site in each as that account. Keep them until step 23.

### 20. The live-update check

This proves that no change is broadcast to anyone who should not have it.

**Do.** In each profile open View → Developer → JavaScript Console and copy that account's token:

```js
copy(JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.endsWith('-auth-token')))).access_token)
```

Run `npm run realtime:check` and paste, at the hidden prompts, the project URL, the publishable key, then the tokens of Owner A, the Manager and the Helper. Never put a token in a file or a chat. Tokens expire within the hour.

**See.** The first line starts `PASS  subscribers are who they stand for`, each listener reads `0 changes delivered`, and the last line is `realtime:check PASSED`. `refused (RealtimeDisabledForConfiguration)` is expected. Any other ending: [SETUP.md §9.8](SETUP.md#9-synthetic-test-accounts-and-opening-the-gate) explains each message. `changes delivered` means `npm run access:close` and stop.

**Undo.** It leaves two archived `SYNTHETIC realtime check` items. Leave them.

### 21. The two-editor test

Two people edit one task at the same time. The first save must win, the second person must be told, and nobody's typing may vanish. The test makes its own task, so it does not depend on anything from step 19 except the project.

**Do and see.**

| # | Profile | Do | See |
| --- | --- | --- | --- |
| 1 | Owner A | In `SYNTHETIC Test build`, **+ Task**. Title `SYNTHETIC two editors`, Due 01/30/2027, **Add task** | The task opens. Copy its address, which ends in `task=…` |
| 2 | Helper | Open that address | The same task, due 01/30/2027. **Leave it open** |
| 3 | Owner A | Change the title to `SYNTHETIC two editors, A first`. **Save** | The new title |
| 4 | Helper | Without reloading, type `SYNTHETIC note from Helper` in Description. **Save** | "Someone else saved this task while you were editing…", with **Reload (discard mine)** and **Reapply my changes**. The typed note is still there |
| 5 | Helper | In Due, change only the month from 01 to 02, which makes February 30. Press **Reapply my changes** | "Due is not a real date. Correct it or clear the field." Nothing is saved |
| 6 | Owner A | Reload the page | Due is still 01/30/2027 and there is no note yet |
| 7 | Helper | Correct Due to 02/28/2027. **Reapply my changes** | Owner A's title, the Helper's note and 02/28/2027, all together |
| 8 | Owner A | Reload the page | The same three values |

It fails if the second save goes through at step 4 without a warning, if a date disappears at step 5, or if either person's text is missing at step 8. On a failure, stop before Part J and send Claude the step number.

**Undo.** As Owner A, open the task and press **Archive**.

### 22. Both export files arrive

The local tests check what is in the files. Only a real browser shows whether both reach the disk.

**Do.** As Owner A open `SYNTHETIC Test build` and press **Export**, once on the Mac and once on your phone. If the browser asks whether to allow several downloads, allow it.

**See.** "Exported 2 files." and two files: `synthetic-test-build-tasks.csv` and `synthetic-test-build-updates.csv`. Open the tasks file: one row per task. If one file is missing, record which device. It does not block the rest of the sitting, but tell Claude.

**Undo.** Delete the files.

### 23. Close the profiles

**Do.** Press **Sign out** in all three, then delete the three Chrome profiles.

**See.** The profiles are gone from the profile menu.

**Undo.** Make them again if a check must be repeated.

---

## Part G · Backups

Choose a region `<r>` (for example `us-central1`) and a random `<suffix>`. `<p>` is the Google Cloud project ID.

### 24. Billing and services · [LOGIN: Google Cloud] [COSTS MONEY]

**Do.** Console → Billing → link a billing account to the project. Set a budget alert at a small amount. Then:

```sh
gcloud auth login
gcloud config set project <p>
gcloud services enable run.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com \
  storage.googleapis.com monitoring.googleapis.com logging.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com
```

**See.** `Operation … finished successfully.`

**Undo.** Console → Billing → unlink the project. That stops the backups too.

### 25. Buckets, accounts, secrets and the key · [LOGIN: Google Cloud] [COSTS MONEY]

**Do.**

1. Save this as the lifecycle file in the private folder: `{"rule":[{"action":{"type":"Delete"},"condition":{"age":31}}]}`. Then create the buckets and accounts:

   ```sh
   gcloud storage buckets create gs://eden-hq-backups-<suffix> --location=<r> \
     --uniform-bucket-level-access --public-access-prevention --retention-period=30d
   gcloud storage buckets update gs://eden-hq-backups-<suffix> --lifecycle-file=<lifecycle file>
   gcloud storage buckets create gs://eden-hq-backup-status-<suffix> --location=<r> \
     --uniform-bucket-level-access --public-access-prevention
   gcloud iam service-accounts create eden-backup
   gcloud iam service-accounts create eden-backup-watch
   gcloud iam service-accounts create eden-backup-scheduler
   ```

2. In the Console (Security → Secret Manager), so that no value touches the shell, create three secrets:
   - `eden-db-url`: the string from step 14 **without** the `?sslmode=…` ending.
   - `eden-storage-key`: the Supabase secret key (Project Settings → API Keys). This is the only place it goes.
   - `eden-superseded-db-urls`: the single line `# none`.

3. Give each account only what it needs:

   ```sh
   for s in eden-db-url eden-storage-key eden-superseded-db-urls; do
     gcloud secrets add-iam-policy-binding "$s" \
       --member=serviceAccount:eden-backup@<p>.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
   done
   gcloud storage buckets add-iam-policy-binding gs://eden-hq-backups-<suffix> \
     --member=serviceAccount:eden-backup@<p>.iam.gserviceaccount.com --role=roles/storage.objectCreator
   gcloud storage buckets add-iam-policy-binding gs://eden-hq-backup-status-<suffix> \
     --member=serviceAccount:eden-backup@<p>.iam.gserviceaccount.com --role=roles/storage.objectUser
   gcloud storage buckets add-iam-policy-binding gs://eden-hq-backup-status-<suffix> \
     --member=serviceAccount:eden-backup-watch@<p>.iam.gserviceaccount.com --role=roles/storage.objectViewer
   ```

4. Make the encryption key: `age-keygen -o <temporary file in the private folder>`. Copy the **whole file** into the password manager, note the public key it printed (`age1…`), then delete the file. Without that private key no backup can ever be read.

**See.** `gcloud storage buckets list --format="value(name)"` shows both buckets, `gcloud secrets list` shows three secrets, and the password manager holds the key file.

**Undo.** `gcloud secrets delete <name>` and `gcloud iam service-accounts delete <address>`. An empty bucket can be deleted. A bucket holding a set cannot be emptied until the set is 30 days old; that is the point of the retention rule.

### 26. Build and deploy the two jobs · [LOGIN: Google Cloud] [COSTS MONEY]

**Do.**

1. Build the image from a clean `main`:

   ```sh
   gcloud artifacts repositories create eden --repository-format=docker --location=<r>
   git switch main && git pull --ff-only
   gcloud builds submit --config backup/cloudbuild.yaml \
     --substitutions _IMAGE=<r>-docker.pkg.dev/<p>/eden/eden-backup:$(git rev-parse --short HEAD)
   ```

   If the build cannot push, give the Cloud Build account `roles/artifactregistry.writer` on the `eden` repository only.

2. Write the env-vars file (YAML) in the private folder. The certificate is the text of the file from step 14, each line indented two spaces:

   ```yaml
   EDEN_BACKUP_BUCKET: eden-hq-backups-<suffix>
   EDEN_STATUS_BUCKET: eden-hq-backup-status-<suffix>
   EDEN_AGE_RECIPIENT: <the age1… public key>
   EDEN_DB_CA_PEM: |
     <the certificate text>
   ```

3. Deploy. `<tag>` is the short commit from the build:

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

**See.** `gcloud run jobs list --region <r>` shows both jobs.

**Undo.** `gcloud run jobs delete <job> --region <r>`.

### 27. Take the first backup by hand · [LOGIN: Google Cloud] [COSTS MONEY]

The drill in Part I restores this set, so take it now, while the project holds only the six test accounts.

**Do.** Check that Supabase → Authentication → Users lists exactly six test accounts. Then:

```sh
gcloud run jobs execute eden-backup --region <r> --wait
gcloud storage ls gs://eden-hq-backups-<suffix>/sets/
gcloud storage ls gs://eden-hq-backups-<suffix>/sets/<timestamp>/
gcloud run jobs execute eden-backup-watch --region <r> --wait
```

**See.** The execution completes. The set holds six objects: `roles.sql.age`, `eden.dump.age`, `auth.dump.age`, `migrations.dump.age`, `manifest.json.age` and, written last, `COMPLETE`. The watch run completes and its log line reads `eden_backup_watch_ok`. If the first run fails, its log line `eden_backup_failed` carries the reason; the usual causes are the connection string or the certificate.

**Undo.** Not possible for 30 days, by design. The set is encrypted and holds test data only.

### 28. Schedules and alerts · [LOGIN: Google Cloud] [COSTS MONEY]

**Do.**

```sh
gcloud scheduler jobs create http eden-backup-daily --location <r> --schedule "0 9 * * *" --time-zone Etc/UTC \
  --uri "https://run.googleapis.com/v2/projects/<p>/locations/<r>/jobs/eden-backup:run" --http-method POST \
  --oauth-service-account-email eden-backup-scheduler@<p>.iam.gserviceaccount.com \
  --oauth-token-scope https://www.googleapis.com/auth/cloud-platform
gcloud scheduler jobs create http eden-backup-watch-hourly --location <r> --schedule "15 * * * *" --time-zone Etc/UTC \
  --uri "https://run.googleapis.com/v2/projects/<p>/locations/<r>/jobs/eden-backup-watch:run" --http-method POST \
  --oauth-service-account-email eden-backup-scheduler@<p>.iam.gserviceaccount.com \
  --oauth-token-scope https://www.googleapis.com/auth/cloud-platform
gcloud logging metrics create eden_backup_alerts \
  --log-filter='resource.type="cloud_run_job" AND (jsonPayload.message="eden_backup_stale" OR jsonPayload.message="eden_superseded_was_open")'
gcloud logging metrics create eden_backup_watch_ok \
  --log-filter='resource.type="cloud_run_job" AND jsonPayload.message="eden_backup_watch_ok"'
gcloud run jobs execute eden-backup-watch --region <r> --wait
```

Then Monitoring → Alerting → Edit notification channels → add your email address. Create three policies that notify it:

1. `logging/user/eden_backup_alerts` above 0.
2. Cloud Run Job → Completed execution count, filter `result = failed`, jobs `eden-backup` and `eden-backup-watch`, above 0.
3. Metric absence: `logging/user/eden_backup_watch_ok` absent for 3 hours.

**See.** `gcloud scheduler jobs describe eden-backup-daily --location <r> --format='value(httpTarget.uri)'` ends in `/jobs/eden-backup:run`, and the same for `eden-backup-watch-hourly` ends in `/jobs/eden-backup-watch:run`. Alerting lists three enabled policies. To test the email, make the watch complain once:

```sh
gcloud run jobs update eden-backup-watch --region <r> --update-env-vars STALE_AFTER_HOURS=0
gcloud run jobs execute eden-backup-watch --region <r> --wait
gcloud run jobs update eden-backup-watch --region <r> --update-env-vars STALE_AFTER_HOURS=26
```

The log line reads `eden_backup_stale` and an alert email follows within a few minutes. If it reads `eden_backup_watch_ok`, the set is only minutes old: wait five minutes and run the middle command again before the last one. Check the value is back at 26: `gcloud run jobs describe eden-backup-watch --region <r>`.

**Undo.** `gcloud scheduler jobs pause <name> --location <r>` stops a schedule and `resume` restarts it. Delete the policies in Alerting.

---

## Part H · Prepare the drill

### 29. Change the roster after the backup

The drill must prove that a restored copy takes its access from today's roster, not from yesterday's rows.

**Do.** In the synthetic roster, change Owner C to `member` on the `stay_eden_ops` line, and delete the Helper's line. Apply it as in step 17: dry run, real run, `roster:show`.

**See.** Owner C is a member in Stay Eden and still an owner in Home building. The Helper is gone from Home building.

**Undo.** Restore the two lines and apply again.

---

## Part I · The restore drill

Test data only. **This drill runs once, before any real person exists here.** Every later drill follows [SETUP.md §14](SETUP.md#14-later-restore-drills-real-data-never-opened) instead.

### 30. Restore into a throwaway project · [LOGIN: Supabase] [LOGIN: Google Cloud] [COSTS MONEY: on a paid Supabase plan]

**Do.**

1. Supabase → New project `eden-hq-drill`. Save its password, URL, publishable key and session-pooler string (as in step 14) as a **separate** password-manager entry. Add `<drill ref>,<drill publishable key>,drill,closed` to the register, and save the register to a temporary file.
2. Download and decrypt the set from step 27. `<private key file>` is the `age` key from the password manager, saved temporarily:

   ```sh
   gcloud storage cp -r gs://eden-hq-backups-<suffix>/sets/<timestamp> <private folder>
   mkdir <decrypted set folder>
   for f in roles.sql eden.dump auth.dump migrations.dump manifest.json; do
     age -d -i <private key file> <private folder>/<timestamp>/$f.age > <decrypted set folder>/$f
   done
   cp <private folder>/<timestamp>/COMPLETE <decrypted set folder>/COMPLETE
   ```

3. Restore and verify, pasting the **drill's** string at each prompt:

   ```sh
   npm run restore:apply -- <decrypted set folder> --register <register file>
   npm run restore:verify -- <decrypted set folder> --expected-accounts <expected-accounts file>
   ```

4. Drill → Authentication → Users: if any user shows a session, sign them out. A set holds no sessions, so there should be none.

**See.** Every line of `restore:verify` reads PASS, including `4 owners × 2 workspaces, is_member false, no workspace listed` and the check that the accounts are exactly the six test accounts. If the accounts line fails, treat the copy as real data: never open it, go to step 32.1.

**Undo.** Delete the drill project and mark it `deleted` in the register. `restore:apply` refuses a project that already holds anything, so a failed restore means a new drill project, never a second try on the old one.

### 31. Check the closed copy, then open it · [LOGIN: Supabase] [LOGIN: Google Cloud]

**Do.**

1. On the drill project set **Exposed schemas** to exactly `eden_api`, then:

   ```sh
   K='<drill publishable key>'; U='https://<drill ref>.supabase.co'
   curl -s "$U/rest/v1/rpc/my_workspaces" -X POST -H "apikey: $K" -H "Content-Profile: eden_api" -H 'Content-Type: application/json' -d '{}'
   curl -s "$U/rest/v1/workspaces" -H "apikey: $K" -H "Accept-Profile: eden"
   curl -s "$U/graphql/v1" -X POST -H "apikey: $K" -H 'Content-Type: application/json' -d '{"query":"{__schema{types{name}}}"}'
   curl -s "$U/storage/v1/bucket" -H "apikey: $K"
   curl -s -o /dev/null -w '%{http_code}\n' "$U/storage/v1/object/receipts/SYNTHETIC-probe" -H "apikey: $K"
   curl -s -o /dev/null -w '%{http_code}\n' "$U/storage/v1/object/public/receipts/SYNTHETIC-probe"
   ```

2. Close production, because only one Eden project may serve at a time: `npm run access:close` with the **production** string. Mark production `closed` in the register.
3. Point a local copy of the app at the drill:
   - Drill → Authentication → Providers: Google on, with the client ID and secret from step 10; everything else off. URL Configuration: Site URL `http://127.0.0.1:5173`, Redirect URLs `http://127.0.0.1:5173/auth/callback`.
   - Google Cloud → the OAuth client: add the redirect URI `https://<drill ref>.supabase.co/auth/v1/callback` and the JavaScript origin `http://127.0.0.1:5173`.
   - In the clone, a `.env.local` file with `VITE_SUPABASE_URL=https://<drill ref>.supabase.co` and `VITE_SUPABASE_PUBLISHABLE_KEY=<drill publishable key>`.
4. Apply **today's** synthetic roster to the drill (dry run, real run, `roster:show`), then open it with the **drill's** string and start the app:

   ```sh
   npm run access:open -- <register file> --synthetic-data --expected-accounts <expected-accounts file>
   npm run dev
   ```

   Save the register file again first, so that it shows production `closed`. The command also asks for production's string, to read that its gate is closed. Mark the drill `serving`.

**See.** From the six requests: a permission error; a refusal; no `eden` type; `[]`; then 400 or 404 twice, never 200. Any other answer: do not go on to 31.2, go to step 32. At `http://127.0.0.1:5173`, signing in one account at a time:

| Account | Sees |
| --- | --- |
| Owner C | Stay Eden as a member (no New property, no Archive), Home building as an owner |
| Helper | "Ask Hank for workspace access." |
| Manager | Stay Eden only |
| Owner A | The restored `SYNTHETIC` project and property |

**Undo.** Step 32, whatever the result.

### 32. Tear the copy down and reopen production · [LOGIN: Supabase] [LOGIN: Google Cloud]

Do this on a pass, a failure or a change of mind.

**Do.**

1. `npm run access:close` with the **drill's** string. Then drill → Project Settings → API Keys: delete its keys. Delete the drill project. Mark it `deleted` in the register.
2. Remove the drill's redirect URI and the `127.0.0.1` origin from the Google client. Delete `.env.local`, the decrypted folder, the downloaded set and the temporary key file.
3. `npm run access:open -- <register file>` with the **production** string and a freshly saved register. Mark production `serving`.

**See.** `Gate open for <ref>`. The production site shows Owner A both workspaces. Supabase lists one Eden project. Write the set's timestamp, how long the drill took and pass or fail in your private recovery log.

If the drill failed, stop here. Production still holds test data only.

**Undo.** `npm run access:close`.

---

## Part J · Real people

### 33. Everyone signs in once · [LOGIN: Google, each real person]

**Do.** If the Google app is in Testing, add the four owners and the manager as test users first. Then ask each to open the site and sign in once. Run `npm run roster:pending`.

**See.** Each person reads "Ask Hank for workspace access." `roster:pending` lists them. Check that every address is the one you expect.

**Undo.** Delete the user in Supabase → Authentication → Users. They have no access to anything yet.

### 34. Move Supabase to Pro · [LOGIN: Supabase] [COSTS MONEY: $25 a month]

Decision D1. The Free plan can pause a quiet project, and the app is then down until you press Resume.

**Do.** Supabase → the organization → Billing → change the plan to Pro. Keep the spend cap on.

**See.** The organization shows Pro. The site still works.

**Undo.** Change the plan back to Free on the same page.

### 35. Apply the real roster

**Do.** Write the **real roster** in the password manager, same header as step 16: an `owner` line in **both** workspaces for each of the four owners, and one `member` line in `stay_eden_ops` for the manager. Leave out every test account. Save it to a temporary file and apply it as in step 17: dry run, read it, real run, `roster:show`. Delete the temporary file.

**See.** Four owners in Home building; the same four and the manager in Stay Eden operations; the test accounts counted only as revoked. The last line reads `people with an owner row, current or revoked: 8`. Write that number and the date in the recovery log. If someone was away it is lower: one less for each missing owner.

**Undo.** Apply a corrected roster. It takes effect on each person's next request. `access:close` if you are unsure.

### 36. Prove it with the real accounts

**Do.** Ask the manager to open the site on their phone. Open it yourself on yours. Then archive `SYNTHETIC Test build` and `SYNTHETIC Test cottage`.

**See.** The manager lands directly in Stay Eden operations and has no workspace switcher. You see both workspaces, with empty project lists once the samples are archived.

If the manager can see Home building, run `npm run access:close` at once and read `roster:show`: the roster has a wrong line.

**Undo.** **Show archived** → the project → **Restore project**.

**Stage 1 is live.** Create the first real project with **New project** and type the tasks in by hand. Leave unknown dates and assignees empty.

---

## Part K · In the days after

| # | When | Do | See | Undo |
| --- | --- | --- | --- | --- |
| 37 | The next two mornings, after 09:00 UTC. Leave the Mac off overnight **[LOGIN: Google Cloud]** | `gcloud storage ls gs://eden-hq-backups-<suffix>/sets/` and `gcloud storage cat gs://eden-hq-backup-status-<suffix>/status/latest.json` | Two scheduled sets about 24 hours apart, each with `COMPLETE`. `latest.json` names the second | Not needed |
| 38 | Any afternoon **[LOGIN: Google Cloud]** | `gcloud scheduler jobs pause eden-backup-watch-hourly --location <r>`, wait 3 hours, then `resume` | The missing-heartbeat email | `resume` |
| 39 | After the first scheduled set that follows step 35 **[LOGIN: Supabase, Google Cloud]** **[COSTS MONEY: a drill project for an hour or so]** | Rehearse the real-data drill, [SETUP.md §14](SETUP.md#14-later-restore-drills-real-data-never-opened). That copy is **never opened** | Every line PASS, and the owner count equals the number you wrote down in step 35 | Delete the drill project |
| 40 | Every three months, and after any change to the backup job | The same drill | The same | The same |

## DECISIONS

Numbered in one list with [PLAN-STAGE-2.md](PLAN-STAGE-2.md), which holds D6 to D14. Each has a default, used above unless you say otherwise.

| # | Choice | Default, and why | The alternative |
| --- | --- | --- | --- |
| D1 | Which Supabase plan? | Free through the drill, Pro from step 34. The drill copy costs nothing on Free, and a family app should not pause itself in a quiet week | Stay on Free and press Resume if it ever pauses |
| D2 | Let real people in the same day? | Yes, once the drill passes. The first backup of real data is then the next scheduled one. The two-night check (37) follows | Wait until check 37 passes and start Part J two days later |
| D3 | Site address | A Netlify address that names neither the family nor a property. Changing it later means repeating steps 11 and 12 | A domain you own |
| D4 | Keep the strict gate rule? | Yes. `access:open` refuses while any former project cannot be read back as closed, even one whose keys were deleted. The spec text is looser; [STAGE1.md](STAGE1.md#open-review-items-carried-as-tests) asks you to confirm | The spec's fallback, a small code change |
| D5 | Does a second owner hold the backup key? | Not yet; you alone. If you lose it, no backup can be read | Give a copy to one other owner of both workspaces |
