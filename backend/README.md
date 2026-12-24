# ClinicOS backend

REST API for ClinicOS: accounts, sign-in sessions, organisations, roles, permissions, members and invitations.
NestJS 11 · TypeScript · Prisma ORM 7 · Neon serverless PostgreSQL. No Docker and no local database.

The admin panel (`../admin-panel`) is a separate app that talks to this API over versioned REST (`/v1/...`).

---

## 1. Folder structure

```
backend/
  backend.env.example        configuration template (copy to backend.env, which is git-ignored)
  prisma.config.ts           Prisma CLI settings: schema path, migrations path, DIRECT_URL for migrations
  prisma/
    schema.prisma            database models, enums, relations, indexes, unique constraints
    migrations/              SQL migrations, applied in order by `prisma migrate deploy` (commit these)
  src/
    main.ts                  starts the HTTP server
    app.module.ts            wires the feature modules and the global guards
    app.factory.ts           HTTP hardening: headers, CORS, rate limit, cookies, CSRF check, logging
    config/                  environment validation (fails fast on missing or unsafe settings)
    database/                Prisma client (one connection pool per process), transaction helper
    generated/prisma/        generated Prisma client (created by `prisma generate`, git-ignored)
    common/
      errors/                AppError and the global error filter (one response envelope)
      validation/            Zod helpers and shared field rules (email, password, name, code)
      middleware/            request id + no-store, Origin check (CSRF)
      security/              Postgres-backed rate limiter shared by all instances
      audit/                 append-only audit log
      mail/                  email sending (EmailJS or SMTP, or the console in development)
      decorators/, utils/    request context, crypto helpers
    modules/
      auth/                  register, login, logout, sessions, verification codes, password reset/change
      users/                 user repository and profile endpoints
      permissions/           permission catalogue, access calculation, AccessGuard, permission decorators
      roles/                 role CRUD with grant rules and optimistic locking, default role templates
      organisations/         clinic creation (onboarding) and branches
      members/               organisation members, role assignment, suspension
      invitations/           staff invitations and acceptance
      patients/              patient master records: registration, search, editing, status, duplicates
      scheduling/            therapists, weekly availability, slot generation, care scope, clinic time
      appointments/          booking, lifecycle (confirm, check-in, start, complete, cancel, no-show, reschedule)
      staff/                 staff records, branch assignments, login invitations, attendance, leave and blocks
      clinical/              encounters (SOAP, signing), vitals, diagnoses, allergies, safety alerts, notes, worklist,
                             prescriptions, diagnostic orders and results, referrals, care plans, incident reports
      billing/               service catalogue and prices, billing settings, charges, invoices, payments and
                             allocations, receipts, refunds, statement import and reconciliation, the finance ledger
      health/                liveness and readiness probes
  test/
    unit/                    no database needed (`npm test`)
    integration/             full flows against a separate Neon test branch (`npm run test:integration`)
```

Every feature module has the same layers, and they stay separate:

| Layer | File | Does | Never does |
| --- | --- | --- | --- |
| Controller | `*.controller.ts` | HTTP: route, validate input with Zod, call the service, set cookies | business rules, database access |
| Service | `*.service.ts` | business rules, transactions, audit entries | parse HTTP, write SQL |
| Repository | `*.repository.ts` | Prisma queries | business decisions |
| Schemas | `*.schemas.ts` | request validation rules | |

### Adding a new module (for example `patients`)

1. Add models to `prisma/schema.prisma`, then `npm run db:migrate:dev -- --name add_patients` (see section 4).
2. Create `src/modules/patients/` with `patients.module.ts`, `.controller.ts`, `.service.ts`, `.repository.ts`, `.schemas.ts`.
3. Use `@Controller({ path: 'patients', version: '1' })` and protect each route with `@RequirePermissions('patients.view')`.
   Every route already needs a signed-in, verified user; `@Public()` is the only way out.
4. New permission ids go in `src/modules/permissions/permission-catalogue.ts` **and** the web app's
   `admin-panel/src/features/role-management/data/roles.js`. A unit test fails if the two differ.
5. Add the module to `imports` in `src/app.module.ts`.

---

## 2. Requirements

- Node.js 22 or newer (`node -v`)
- A Neon account (free tier is enough to start): https://neon.tech

---

## 3. Neon database setup

### 3.1 Create the project

1. Sign in at https://console.neon.tech and click **New project**.
2. **Project name:** `clinicos`. **Postgres version:** 17 (16 also works). **Region:** the one closest to where the
   backend will run (for users in India, the closest Asia-Pacific region Neon offers).
3. Click **Create project**. Neon creates a branch called `main`, a database called `neondb` and an owner role.

### 3.2 Copy the two connection strings

1. On the project dashboard click **Connect**.
2. Choose **Branch:** `main`, **Database:** `neondb`, **Role:** the owner role.
3. Switch **Connection pooling** **ON**. Copy the string; its host contains `-pooler`. This is `DATABASE_URL`.
4. Switch **Connection pooling** **OFF**. Copy the string; the same host without `-pooler`. This is `DIRECT_URL`.

Why two? The API uses the pooled endpoint (PgBouncer), so many API instances share few database connections.
Migrations need a direct session-level connection, which the pooler does not provide.

### 3.3 Put them in `backend/backend.env`

```bash
cd backend
cp backend.env.example backend.env     # Windows PowerShell: Copy-Item backend.env.example backend.env
```

Open `backend.env` and replace the two placeholder lines:

```
DATABASE_URL=postgresql://<role>:<password>@ep-<name>-pooler.<region>.aws.neon.tech/neondb?sslmode=require&channel_binding=require
DIRECT_URL=postgresql://<role>:<password>@ep-<name>.<region>.aws.neon.tech/neondb?sslmode=require&channel_binding=require
```

Set `TOKEN_PEPPER` too, if it is empty:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

`backend.env` is git-ignored. Do not commit it, paste it into chat tools, or copy any of it into the admin panel.

### 3.4 Optional: a test branch

The integration tests delete all data in the database they use, so they need their own branch.

1. In the Neon console open **Branches** and click **Create branch**. Name it `test`, from `main`.
2. Click **Connect** for the `test` branch and copy the pooled and direct strings as in 3.2.
3. Add them to `backend.env`:

```
TEST_DATABASE_URL=<pooled string of the test branch>
TEST_DIRECT_URL=<direct string of the test branch>
```

The test setup refuses to run if these point at the same branch and database as `DATABASE_URL` / `DIRECT_URL`.

---

## 4. Prisma: migrations and the client

| Command | When |
| --- | --- |
| `npm install` | Installs packages and generates the Prisma client (`postinstall`). |
| `npm run db:migrate:deploy` | Applies every pending migration in `prisma/migrations` to the database in `DIRECT_URL`. Run it once after setup and before every release. Never resets data. |
| `npm run db:migrate:status` | Shows which migrations the database has and which are pending. |
| `npm run db:migrate:dev -- --name <change>` | Development only: after editing `schema.prisma`, creates a new migration folder and applies it. Commit the folder. |
| `npm run db:generate` | Regenerates the client after a schema change (also part of `build`). |
| `npm run db:validate` | Checks `schema.prisma` without touching a database. |
| `npm run db:studio` | Opens Prisma Studio to browse data. Be careful on the production branch. |

`db:migrate:dev` uses a temporary "shadow" database to check the migration. Neon's owner role can usually create it.
If it reports it cannot create the shadow database, create a database named `clinicos_shadow` in the Neon console
(**Databases** → **New database**) and set `SHADOW_DATABASE_URL` in `backend.env` to its **direct** string.
Never run `migrate dev` or `migrate reset` against the production branch.

### What the first migration creates

`prisma/migrations/20261115000000_init` creates these tables, with foreign keys, unique indexes and CHECK constraints:

| Table | Holds |
| --- | --- |
| `users` | account, Argon2id password hash, verification and lock state |
| `sessions` | one row per signed-in browser (hash of the cookie token), expiry, last activity |
| `verification_codes` | email verification and password reset codes (hashed), attempts |
| `organisations`, `branches` | clinics and their branches |
| `memberships`, `membership_roles` | who belongs to which organisation, with which roles |
| `roles`, `role_permissions`, `role_branches` | roles, their permissions and branch scope |
| `invitations` | staff invitations (hashed token), expiry, acceptance |
| `rate_limits` | shared rate-limit counters |
| `audit_log` | security events |

`prisma/migrations/20261115120000_patients_appointments` adds:

| Table | Holds |
| --- | --- |
| `patients` | organisation-level patient master record (MRN, demographics, contact, emergency contact, home branch, status) |
| `practitioners` | therapist profile for a member: display name, specialty, department, room, slot length |
| `practitioner_availability` | weekly consulting windows per branch (weekday + minutes after midnight, clinic local time) |
| `appointments` | bookings: patient, therapist, branch, start/end, type, status, channel, queue token |
| `appointment_events` | append-only history of every booking and status change |
| `org_counters` | per-organisation numbering (PT-000001, APT-000001, daily queue tokens) |

`prisma/migrations/20261116090000_staff_clinical_core` adds:

| Table | Holds |
| --- | --- |
| `staff_members`, `staff_branches` | people who work for the organisation (login optional), their branches and primary branch |
| `attendance_records`, `attendance_corrections` | one record per person, branch and day, with check-in and check-out times; every correction keeps the previous values |
| `staff_leaves` | leave and time blocks; while scheduled they remove the person's bookable slots |
| `encounters` | consultations: complaint, SOAP, in progress → signed (locked) |
| `vital_signs`, `diagnoses`, `allergies` | chart entries, with range and format checks |
| `clinical_alerts` | safety flags; acknowledging needs a disposition and justification |
| `clinical_notes`, `note_addenda` | signed notes (filed when an encounter is signed) and their addenda |

`prisma/migrations/20261117100000_orders_referrals_care` adds:

| Table | Holds |
| --- | --- |
| `prescriptions`, `prescription_items`, `prescription_events` | signed medication orders (never edited; a SHA-256 hash of the signed content), their lines and activity |
| `diagnostic_orders`, `diagnostic_order_items`, `order_events` | lab and imaging orders: ordered → specimen collected → result → reviewed (or cancelled) |
| `referrals`, `referral_events` | outgoing and received referrals, their response window and follow-up log |
| `care_plans`, `care_plan_goals`, `care_plan_interventions`, `care_plan_reviews` | care plans with a lead therapist, goals, interventions and every progress review |
| `incidents` | patient-safety reports; an anonymous report stores no reporter |

It also links an alert to the order whose result raised it (`clinical_alerts.order_id`) and lets an alert have no
creator (raised by an anonymous incident report).

`prisma/migrations/20261118090000_billing_finance` adds:

| Table | Holds |
| --- | --- |
| `billing_services`, `billing_service_prices` | the service catalogue: default price, tax treatment and GST rate, and the branches offering each service (with an optional branch price) |
| `billing_settings` | the organisation's billing defaults: model, enabled payment methods, advance, partial-payment and allocation policies |
| `charges` | an amount owed for one service, priced from the catalogue at the patient's branch; draft → unbilled → invoiced |
| `invoices`, `invoice_lines` | issued invoices; lines and totals are fixed at issue |
| `payments` | money received, each with its receipt number; never edited |
| `payment_allocations` | parts of a payment applied to invoices; a negative row releases an allocation for a refund |
| `refunds` | refund requests: pending → approved → processed (or rejected / failed) |
| `statement_imports`, `statement_lines`, `reconciliation_exceptions` | uploaded bank / gateway statements, each line's match to a payment, and the exceptions worked to a resolution |
| `finance_events` | the activity history of services, settings, charges, refunds and exceptions |

CHECK constraints keep amounts positive, totals consistent (`total = gross − discount + tax`), a due date on or
after the invoice date, a charge linked to an invoice exactly when invoiced, and a refund's decision, completion
and bank / gateway reference in step with its status.

`prisma/migrations/20261118120000_inventory_pharmacy` adds:

| Table | Holds |
| --- | --- |
| `stock_items`, `stock_item_suppliers` | the item master: code, category, units, safety / reorder / maximum levels, unit price, schedule, the medicine code and strength used to match prescriptions, and approved suppliers |
| `stock_locations` | stores and pharmacies, each in one branch |
| `suppliers` | supplier master data, with an active flag |
| `stock_batches` | stock per item, location and batch: posted, reserved and quarantined units, expiry, bin |
| `stock_movements` | the append-only stock ledger: every receipt, transfer, dispense, adjustment and restock, with the available quantity after it |
| `stock_requests`, `stock_request_lines`, `stock_reservations` | replenishment requests from a pharmacy, the approved quantities, and the store batches reserved for them |
| `stock_transfers`, `stock_transfer_lines` | stock moving between locations: ready → in transit → received (or cancelled) |
| `purchase_orders`, `purchase_order_lines` | orders to suppliers |
| `goods_receipts`, `goods_receipt_lines`, `receipt_discrepancies` | goods received against an order, the batches accepted, and short / damaged deliveries worked to a resolution |
| `stock_adjustments` | count corrections: draft → posted (or rejected) |
| `dispenses`, `dispense_lines` | each dispensing against a prescription, with the batch and unit price of every line |
| `pharmacy_cases` | returns and discrepancies reported at a pharmacy, and their decision |
| `inventory_events` | the activity history of suppliers, requests, transfers, orders, receipts, adjustments and cases |

CHECK constraints keep stock quantities, levels and prices non-negative, reserved plus quarantined units within the
posted units, a transfer between two different locations, received quantities within those sent or ordered, and an
adjustment's decision time in step with its status.

`prisma/migrations/20261119090000_payroll` adds:

| Table | Holds |
| --- | --- |
| `payroll_settings` | the organisation's statutory rules: EPF, ESIC, professional tax (state and slabs) and TDS, each switchable with its rate, cap or ceiling, and the pay day |
| `pay_profiles` | how each staff member is paid: employment type, pay model (monthly, per visit, per shift, hourly), rate, and bank name, IFSC and the last 4 digits of the account (never the full number), with who verified them |
| `payroll_cycles` | one run per month: draft → approved → processed, its branch and employment scope, and the totals fixed when processed |
| `payroll_entries` | a person's line in a run: included, review status, any paid days or units entered in place of the records (with the reason), and the payslip fixed at processing with its bank reference (UTR) once paid |
| `payroll_adjustments` | additions and deductions for a month: pending → approved or rejected, and the run that paid them |
| `payroll_advances`, `advance_recoveries` | salary advances (pending approval → pending disbursal → awaiting acknowledgement → active → settled, or rejected) and each instalment taken from a payslip |
| `payroll_events` | the payroll activity log |

Amounts are stored in whole paise and rates in basis points. CHECK constraints keep rates between 0 and 100%, the pay day
between 1 and 28, an IFSC and four-digit account ending, months as `YYYY-MM`, positive amounts, 1 to 12 instalments, and
status, decision, processing and payment timestamps in step with each other.

`prisma/migrations/20261123090000_configuration` adds:

| Table | Holds |
| --- | --- |
| `organisations` (new columns) | phone, email, logo, clinic classification, operational structure, specialties, and whether the clinic accepts insurance |
| `branches` (new columns) | address lines, PIN code, country, phone, email, facility type and the primary-branch flag (one per organisation) |
| `branch_hours` | weekly opening sessions per branch (weekday, start, end, label), up to four a day |
| `branch_closures` | one exception per branch and date: closed all day, or special hours, with the reason and who added it |
| `departments`, `department_branches` | the organisation's master list of departments (code, name, type, status, version) and the branches each operates at |
| `insurance_partners` | insurers and TPAs the clinic works with, listed or added by hand, active or not |
| `insurance_documents` | signed agreement PDFs (at most 10 MB), served through the API only |
| `insurance_agreements`, `insurance_agreement_branches` | an agreement (`AGR-0001`): insurer, optional TPA, reference, dates, billing methods, coverage, PDF, branches, status draft → active → ended, who activated it |

The migration marks each organisation's earliest branch as primary and creates departments from the department text
already on staff, therapist and service records, at every branch. CHECK constraints keep the PIN format, session and
special-hours times in order, agreement dates in order, the document size, and an active agreement's activation stamp.

`prisma/migrations/20261216090000_insurance_policies_claims` adds:

| Table | Holds |
| --- | --- |
| `insurance_agreements` (new columns) | who ended an agreement and when |
| `patient_insurance_policies` | a patient's policies: insurer, TPA, policy number and member ID, holder, dates, sum insured, available cover, eligibility, verification, archived date, version |
| `insurance_policy_documents`, `insurance_claim_documents` | card images and claim papers (PDF at most 10 MB, images at most 5 MB), served through the API only |
| `insurance_claims` | a claim (`CLM-000001`) on one invoice with its policy, agreement, insurer, TPA, branch, amounts, references and dates |
| `insurance_claim_status_history` | every status change: from, to, remarks, who and when |

A partial unique index allows one claim that is not rejected per invoice. CHECK constraints keep amounts and dates in
order. The migration gives the new `insurance.*` permissions to the built-in (system) roles only; other existing roles
get them in Role Management.

`prisma/migrations/20261122090000_content_reviews` adds:

| Table | Holds |
| --- | --- |
| `growth_integrations` | each organisation's Meta and Google Business Profile connection: status, settings, encrypted credentials, last check |
| `media_assets` | uploaded post images (JPEG, PNG, WebP, at most 5 MB) |
| `content_templates` | versioned post copy |
| `content_posts`, `content_publications`, `content_events` | posts with their submitter and approver, the result on each network, and the post's history |
| `branch_profiles`, `special_hours` | each branch's public details, review link, Google location and special hours |
| `reviews`, `review_responses`, `review_notes` | fetched Google reviews, the reply's draft-to-posted path, and internal notes |
| `escalations` | operations follow-up on reviews |

It also adds the `review_request` workflow trigger. CHECK constraints keep the submitter and approver of a post or
reply different people, approved posts and replies with an approver, images within type and size, ratings 1–5, and
special hours with an opening before closing (or closed).

`prisma/migrations/20261121090000_campaigns` adds:

| Table | Holds |
| --- | --- |
| `audiences`, `audience_versions` | rule-based audiences and the append-only history of their rules |
| `campaigns`, `campaign_spend`, `campaign_events` | campaign plans, spend entered by hand, and the campaign history |
| `campaign_broadcasts`, `broadcast_recipients` | confirmed broadcasts, and each address they reached or skipped (with the reason) |
| `workflows`, `workflow_runs` | automatic workflows and each event they acted on |

It also adds `leads.campaign_id` (the campaign a lead was recorded against) and `messages.origin` (`manual`,
`broadcast` or `workflow`, for the weekly limit). CHECK constraints keep budgets positive, dates ordered, weekly
limits between 1 and 14, an active workflow with a template, and every recipient or run either sent or skipped.

`prisma/migrations/20261120090000_messaging` adds:

| Table | Holds |
| --- | --- |
| `messaging_channels` | each organisation's WhatsApp, SMS and email connection: status, non-secret settings, encrypted credentials, the random webhook token, last check and error |
| `message_templates` | versioned wording with category, channel, language, approval status and the provider's template reference |
| `contact_consents` | append-only permission per address and channel: granted or withdrawn, how, by whom and when |
| `conversations` | one per address and channel, optionally linked to a lead or patient and a branch, with status, owner, read state and the last inbound time |
| `messages` | inbound and outbound messages with the rendered text, template version and parameters, provider id, status, attempts and receipt times |
| `conversation_notes` | internal notes |

CHECK constraints keep addresses in their channel's format, a connected channel with credentials, and inbound messages
in the `received` state only.

`prisma/migrations/20261119120000_leads` adds:

| Table | Holds |
| --- | --- |
| `leads` | an enquiry: lead number, branch, name, mobile, optional email and interest, source, stage (new → contacted → qualified → converted or closed), owner, the open follow-up (next action and due time) and, once converted, the linked patient with who converted it and when |
| `lead_activities` | each lead's append-only history: creation, edits with old → new values, interactions with type and outcome, re-engagement and conversion |

CHECK constraints keep the mobile format, make a lead converted exactly when it is linked to a patient, and give
converted and closed leads no open follow-up. The migration also grants the new `growth.leads` permission to every
organisation's owner (system) role.

The database itself refuses double booking. Two exclusion constraints (using the `btree_gist` extension) reject an
open appointment (`pending`, `confirmed`, `arrived`, `in_progress`) that overlaps another open appointment with the
same therapist, or with the same patient. Another rejects overlapping weekly windows for one therapist. CHECK
constraints guard mobile, PIN, Aadhaar-last-4, email and blood-group formats, slot lengths and time ranges.

---

## 5. Running locally

Terminal 1, backend:

```bash
cd backend
npm install
npm run db:migrate:deploy
npm run dev                # http://localhost:4000; check http://localhost:4000/health/ready
```

Terminal 2, admin panel:

```bash
cd admin-panel
cp .env.example .env.local # VITE_API_URL=http://localhost:4000
npm install
npm run dev                # http://localhost:5173
```

With no email delivery configured, emails (including verification and reset codes) are printed in the backend
terminal.

### Demo accounts

For testing each role, `npm run demo:seed` (after `npm run build`) creates a separate **ClinicOS Demo Clinic** with
one account per default role:

| Role | Email | Password | Opens at |
| --- | --- | --- | --- |
| Super Admin (owner) | `owner@demo.clinicos.example` | `owner1234` | `/dashboard/owner` |
| Branch Manager | `branch.manager@demo.clinicos.example` | `manager1234` | `/dashboard/branch-manager` |
| Front Desk & Reception | `reception@demo.clinicos.example` | `reception1234` | `/dashboard/reception` |
| Clinician (with a practitioner profile, Mon–Sat 09:00–17:00) | `doctor@demo.clinicos.example` | `doctor1234` | `/dashboard/doctor` |
| Nurse | `nurse@demo.clinicos.example` | `nurse1234` | `/dashboard/nurse` |
| Pharmacist | `pharmacist@demo.clinicos.example` | `pharmacist1234` | `/dashboard/pharmacist` |
| Accountant / Billing | `accounts@demo.clinicos.example` | `accounts1234` | `/dashboard/accounts` |
| HR & Compliance Officer | `hr@demo.clinicos.example` | `hr1234` | `/dashboard/hr` |
| Growth & Marketing | `growth@demo.clinicos.example` | `growth1234` | `/growth` |

The list and passwords live in `src/modules/demo/demo-accounts.ts`. In the admin panel `/dashboard` opens the
address of the signed-in person's role (custom roles use their name, e.g. `/dashboard/lab-technician`); the address
only names the page, and what it shows still follows the role's permissions. Growth & Marketing has no dashboard
permission, so it opens the Growth workspace.

They are ordinary accounts in the database DATABASE_URL points at (shell variables override `backend.env`), see
only the demo clinic, and cannot change their password. `.example` addresses receive no mail, so nobody can take
one over by password reset. Run the seed again to undo what testers changed: it restores the password, each
account's role, the default roles' permissions and the doctor's hours, and touches nothing outside the demo clinic.
With `DEMO_ACCOUNTS=true` the sign-in page lists the accounts and passwords (`GET /v1/auth/demo-accounts`). The
passwords are public either way, so seed and turn this on only for a test or demo deployment, never where real
clinics sign in.

### Email delivery

The backend generates and checks every code; the mail provider only delivers the message. It picks the first
configured option at startup and logs which one is active:

1. **EmailJS** when all four `EMAILJS_` values are set. Sent from the server through the EmailJS REST API, so
   codes never pass through the browser. Setup in the EmailJS dashboard:
   - **Email Services → Add New Service** (for example Gmail) → note the **Service ID**.
   - **Email Templates → Create New Template**: *To Email* `{{to_email}}`, *Subject* `{{subject}}`,
     *Content* `{{message}}` (one generic template serves verification, reset, invitation and notice emails)
     → note the **Template ID**.
   - **Account → General**: copy the **Public Key** and the **Private Key**.
   - **Account → Security**: turn on **Allow EmailJS API for non-browser applications** and **Use Private Key**.
   - The free plan sends 200 emails a month.
2. **SMTP** when `SMTP_URL` is set (`MAIL_FROM` is the sender); the login is checked at startup.
3. **Console** otherwise (development only; production refuses to start without 1 or 2).

A failed send is logged (`Failed to send ...` with the provider's reason) but the API response stays the
same, so it never reveals whether an email address has an account.

### Phone sign-in (Firebase)

Both phone apps verify a mobile number with Firebase Authentication. Firebase sends the SMS and checks the code; the
API never sees or stores it. The app sends the resulting Firebase ID token to the API, which checks Google's signature,
that it came from a phone sign-in, that the number is an Indian mobile and that the code was entered in the last 5
minutes. The API then starts its own session, and the app signs out of Firebase.

| Route | Body | Result |
|---|---|---|
| `POST /v1/patient/auth/phone` | `idToken`, `deviceName`, `platform` | a session, or a 30-minute single-use `registrationToken` for a new number |
| `POST /v1/patient/auth/register` | `registrationToken` and the account details | the new account and a session |
| `POST /v1/auth/app/login` | `mobile`, `password`, `deviceName` | a `ticket`, valid 10 minutes. No SMS is sent by the API |
| `POST /v1/auth/app/verify` | `ticket`, `idToken` | a staff app session. The verified number must be the staff mobile, verified after the password step |

Checking tokens needs only `FIREBASE_PROJECT_ID`; no service-account key is stored.

**Firebase console, once:**

1. Create a project. Switch it to the **Blaze** (pay as you go) plan: Firebase sends real SMS only on Blaze. Check
   Google's current SMS price for India, and set a budget alert.
2. Authentication, Sign-in method: turn on **Phone**.
3. Authentication, Settings, **SMS region policy**: allow **India**. New projects allow no region, so no code is sent
   until this is set.
4. Add two Android apps, `com.clinicos.patient` and `com.clinicos.staff`, each with the SHA-1 **and** SHA-256
   fingerprints of every key that signs it (debug, the cloud build key, and Google Play's key once published).
   Download each `google-services.json` into its app folder.
5. Add two iOS apps with the same ids. Download each `GoogleService-Info.plist` into its app folder.
6. Project settings, Cloud Messaging: upload an **APNs authentication key** from the Apple Developer account. Without
   it an iPhone shows a browser security check before each code.
7. Put the project ID in `FIREBASE_PROJECT_ID`, in `backend.env` and in the Render service.

For trials without SMS, add up to 10 fictional **phone numbers for testing** with fixed codes under the Phone provider.
Do not use real people's numbers.

**The local emulator** needs no Firebase account and sends nothing. Run
`firebase emulators:start --only auth --project demo-clinicos` from a folder with a `firebase.json` that enables the
Auth emulator on port 9099, set `FIREBASE_PROJECT_ID=demo-clinicos` and `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`
for the API, and set `EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST` for a development build of an app (the Android emulator
reaches the computer at `10.0.2.2:9099`). Codes are listed at
`http://127.0.0.1:9099/emulator/v1/projects/demo-clinicos/verificationCodes`. The emulator's tokens are not signed, so
the API refuses to start in production with `FIREBASE_AUTH_EMULATOR_HOST` set.

### Deploying on Render

Layout: the API at `https://api.<your-domain>` and the admin panel at `https://app.<your-domain>`. Both must be
subdomains of one domain, because the session cookie (`__Host-clinicos_session`, `SameSite=Lax`) is only sent
between sites that count as the same site. The API holds the message worker and the live-update connections, so it
runs as one always-on web service, not a serverless function.

**1. Push the code.** Render deploys from GitHub; the repository already has `backend/` and `admin-panel/`.

**2. Create the API (New → Web Service).**

| Setting | Value |
| --- | --- |
| Repository / branch | this repository, `main` |
| Root directory | `backend` |
| Runtime | Node (version 22 or later; set the environment variable `NODE_VERSION` to `22` if needed) |
| Region | Ohio, next to the Neon region (`us-east-2`); every database round trip across regions costs about 250 ms |
| Build command | `npm ci --include=dev && npm run build` (`prisma` and `typescript` are dev dependencies, which Render skips when `NODE_ENV=production`) |
| Pre-deploy command | `npm run db:migrate:deploy` (applies pending migrations before each release; needs `DIRECT_URL`) |
| Start command | `npm start` |
| Health check path | `/health/ready` (answers 200 only when Neon is reachable) |
| Instance type | Starter or higher. The free type goes to sleep after 15 minutes without requests, which stops the message worker, scheduled posts and review fetching |
| Instances | exactly 1 (the worker runs in every instance; see `REALTIME_DATABASE_URL` before scaling out) |

**3. Environment variables** (Environment tab; use the same values as `backend.env` unless noted):

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | the pooled connection string of the **main** Neon branch |
| `DIRECT_URL` | the direct connection string of the same branch (migrations only) |
| `APP_URL`, `CORS_ORIGINS` | `https://app.<your-domain>` (both must be https) |
| `COOKIE_SECURE` | `true` (production refuses to start otherwise); leave `COOKIE_SAMESITE` as `lax` |
| `TRUST_PROXY` | `loopback,linklocal,uniquelocal` followed by Cloudflare's ranges from https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6, comma-separated (requests reach Render through Cloudflare and then several private-network proxies; leaving either out records a proxy as the caller) |
| `TOKEN_PEPPER` | the existing value. A new one invalidates outstanding tokens |
| `MESSAGING_SECRET_KEY` | the existing value. A new one makes every saved WhatsApp, SMS, email and Meta/Google credential unreadable |
| `EMAILJS_*` (all four) or `SMTP_URL` + `MAIL_FROM` | as in `backend.env` |
| `PUBLIC_API_URL` | `https://api.<your-domain>`, the address Meta and MSG91 call and the base of signed image links |
| `MESSAGING_WORKER` | `true` |
| `RAZORPAY_LIVE_MODE` | `false` until every test-mode check has passed, then `true` to accept live Razorpay keys |
| `RAZORPAY_WORKER` | `true` |
| `CLINIC_TIMEZONE` | `Asia/Kolkata` |

Never commit these values; Render stores them as secrets. Keep `TEST_DATABASE_URL` and `TEST_DIRECT_URL` out of
production.

**4. Add the API's custom domain.** In the service's Settings → Custom Domains, add `api.<your-domain>`. At your DNS
provider create the `CNAME` record Render shows. Render issues the HTTPS certificate once the record resolves.

**5. Create the admin panel (New → Static Site).**

| Setting | Value |
| --- | --- |
| Root directory | `admin-panel` |
| Build command | `npm ci && npm run build` |
| Publish directory | `dist` |
| Environment variable | `VITE_API_URL` = `https://api.<your-domain>` (read at build time; changing it needs a new build) |
| Redirects/Rewrites | a rewrite from `/*` to `/index.html` (the app uses client-side routes, so a refresh on `/patients` would otherwise return 404) |

Add the custom domain `app.<your-domain>` the same way, with its own `CNAME`.

**6. Check it.**
- `https://api.<your-domain>/health/live` and `/health/ready` both return `{"status":"ok"}`.
- Sign in at `https://app.<your-domain>`; the browser should keep the session across a refresh.
- The Channels screen shows the webhook address under `https://api.<your-domain>`; use it when connecting WhatsApp.

**7. Releasing.** Every push to `main` redeploys. Migrations run in the pre-deploy step; if one fails, the old
version keeps serving. Never run `migrate dev` or `migrate reset` against the main branch.

**Troubleshooting.**
- *Deploy fails with "Invalid backend configuration"*: the log lists each missing or invalid variable.
- *Login works but the next request is signed out*: the API and the panel are not on subdomains of the same domain,
  or `COOKIE_SECURE`, `APP_URL` or `CORS_ORIGINS` is wrong.
- *Build fails on `tsc` or `prisma` not found*: the build command is missing `--include=dev`.
- *Slow first request after idle*: free instance sleeping; use a paid instance.

---

## 6. Configuration reference (`backend.env`)

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `NODE_ENV` | | `development` | `production` turns on the strict checks below |
| `PORT` | | `4000` | HTTP port |
| `LOG_LEVEL` | | `info` | `fatal` … `trace`, or `silent` |
| `DATABASE_URL` | yes | | Neon **pooled** connection string (API runtime) |
| `DIRECT_URL` | for migrations | | Neon **direct** connection string (Prisma CLI) |
| `DATABASE_POOL_MAX` | | `10` | connections per API process |
| `DATABASE_TX_TIMEOUT_MS` | | `10000` | longest a transaction may run; raise it (for example to `30000`) when the database region is far from the API |
| `DEMO_ACCOUNTS` | | `false` | `true` lists the demo accounts and passwords on the sign-in page; test or demo deployments only |
| `SHADOW_DATABASE_URL` | | | only if `migrate dev` cannot create its shadow database |
| `TEST_DATABASE_URL`, `TEST_DIRECT_URL` | for integration tests | | a separate Neon branch |
| `CORS_ORIGINS` | yes | | admin panel origin(s), comma-separated, no trailing slash |
| `APP_URL` | yes | | admin panel base URL used in email links |
| `TOKEN_PEPPER` | yes | | 32+ random characters; key for hashing session tokens, codes, invitations, rate-limit keys |
| `SESSION_IDLE_MINUTES` | | `30` | session ends after this long without a request |
| `SESSION_MAX_AGE_HOURS` | | `12` | session ends this long after sign-in regardless |
| `COOKIE_SECURE` | production | `false` | `true` on HTTPS; required in production |
| `COOKIE_SAMESITE` | | `lax` | `lax`, `strict` or `none` (needs `COOKIE_SECURE=true`) |
| `EMAILJS_SERVICE_ID`, `EMAILJS_TEMPLATE_ID`, `EMAILJS_PUBLIC_KEY`, `EMAILJS_PRIVATE_KEY` | production (or SMTP) | | EmailJS delivery; all four together |
| `SMTP_URL`, `MAIL_FROM` | production (or EmailJS) | | SMTP delivery; with neither option set, emails print to the console |
| `FIREBASE_PROJECT_ID` | for app sign-in | | the Firebase project that verifies phone numbers (see Phone sign-in). Without it, app sign-in answers `503 PHONE_SIGN_IN_NOT_CONFIGURED` |
| `FIREBASE_AUTH_EMULATOR_HOST` | | | development only: the local Firebase Auth emulator. Refused in production |
| `TRUST_PROXY` | | `0` | proxies allowed to set `X-Forwarded-For`: a hop count (`1` behind one load balancer) or a list of `loopback`, `linklocal`, `uniquelocal`, addresses and CIDR blocks |
| `CLINIC_TIMEZONE` | | `Asia/Kolkata` | IANA zone used for appointment dates, slots and daily queue tokens |
| `MESSAGING_SECRET_KEY` | to connect channels | | 32 random bytes, base64: encrypts each organisation's WhatsApp, SMS and email credentials. Changing it makes saved credentials unreadable |
| `MESSAGING_WORKER` | | `true` | Send queued messages, start due broadcasts, run workflows, publish approved posts and replies, and fetch Google reviews from this process |
| `RAZORPAY_LIVE_MODE` | | `false` | Whether live Razorpay keys (`rzp_live_`) are accepted. Test keys always are |
| `RAZORPAY_WORKER` | | `true` | Check unfinished payments and refunds with Razorpay and free unpaid slots from this process |
| `PUBLIC_API_URL` | for webhooks and post images | | Public https address of this API, shown as the webhook URL and used for the signed image links Meta fetches (a tunnel in development) |
| `KEEP_AWAKE` | | `false` | `true` calls `PUBLIC_API_URL/health/live` every ten minutes so a free Render instance never sleeps; a sleeping one does not always wake and answers `502` until redeployed |
| `REALTIME_DATABASE_URL` | | | Neon **direct** connection string, so live updates (inbox, bookings, notifications) reach every API instance |
| `ABDM_CLIENT_ID`, `ABDM_CLIENT_SECRET` | for ABDM | | the platform's ABDM integrator credentials (one set for every clinic); both or neither. Without them ABDM stays off |
| `ABDM_SECRET_KEY` | with the ABDM credentials | | 32 random bytes, base64: encrypts ABDM message bodies while they are kept |
| `ABDM_ENVIRONMENT` | | `sandbox` | `sandbox` or `production` (production only after ABDM grants it) |
| `ABDM_GATEWAY_URL`, `ABDM_CM_ID` | production | sandbox values | gateway base URL and consent-manager suffix; must be set explicitly for production |
| `ABDM_ABHA_URL`, `ABDM_PHR_URL` | production | sandbox values | ABHA service base URL (ABHA creation and verification) and PHR host (Scan & Share counter QR codes); no production default |
| `ABDM_RETENTION_DAYS` | | `7` | days before stored ABDM message bodies are cleared (1–90) |
| `ABDM_WORKER` | | `true` | send queued ABDM calls and process ABDM messages from this process. ABDM's callback address is `PUBLIC_API_URL` + `/abdm` |

The backend refuses to start with a missing, placeholder or unsafe value and names the variable.
In production it also requires HTTPS for `APP_URL` and `CORS_ORIGINS`, `COOKIE_SECURE=true`, and EmailJS or SMTP.

---

## 7. API reference

Base path `/v1`. JSON in, JSON out.

- Success: `{ "data": ... }` (or `204 No Content`).
- Error: `{ "error": { "code", "message", "details": [{ "field", "issue" }], "traceId" } }`. `message` is safe to show
  to users. `details` carries one message per invalid field. `429` responses include `Retry-After` (seconds).
- Auth: the session is an HttpOnly cookie set by `POST /v1/auth/login`. Browsers send it with `credentials: 'include'`.
- Organisation: routes marked *org* need the `X-Org-Id: <organisation id>` header and an active membership.

### Auth (`/v1/auth`)

| Method & path | Access | Body | Result |
| --- | --- | --- | --- |
| `POST /register` | public | `fullName, email, password` | `202 { status: 'verification_pending', email }`, same for new and existing emails |
| `POST /email-verification/confirm` | public | `email, code` | `200 { status: 'verified' }` or `400 CODE_INVALID` |
| `POST /email-verification/resend` | public | `email` | `202` (always) |
| `POST /login` | public | `email, password` | `200` session (below) + `Set-Cookie`; `401 INVALID_CREDENTIALS`; `403 ACCOUNT_DISABLED`; `429` |
| `POST /logout` | public | | `204`, ends this session and clears the cookie |
| `POST /logout-all` | signed in | | `204`, ends every session of the user |
| `GET /session` | signed in (unverified allowed) | | `200 { user, memberships }` |
| `GET /sessions` | signed in | | `200 [{ id, createdAt, lastSeenAt, expiresAt, ip, userAgent, current }]` |
| `DELETE /sessions/:id` | signed in | | `204`, ends one of your sessions |
| `POST /password-reset/request` | public | `email` | `202` (always) |
| `POST /password-reset/confirm` | public | `email, code, password` | `200`, ends all sessions |
| `POST /password/change` | signed in | `currentPassword, newPassword` | `200`, keeps this session, ends the others; `403 DEMO_ACCOUNT` for demo accounts |
| `GET /demo-accounts` | public | | `200 [{ email, fullName, role, password, summary }]` when `DEMO_ACCOUNTS=true`, else `404` |

Session body: `{ user: { id, email, fullName, emailVerified }, memberships: [{ membershipId, organisation: { id, name, status }, roles: [{ id, name, scope, isSystem }], permissions: [string], branchScope: 'all' | [branchId] }] }`.

### Users, organisations, permissions

| Method & path | Access | Body | Result |
| --- | --- | --- | --- |
| `GET /users/me` | signed in | | `200 { id, email, fullName, emailVerified }` |
| `PATCH /users/me` | signed in | `fullName` | `200` profile |
| `POST /organisations` | signed in | `clinicName, location, city, state, facilityType` | `201` membership; the caller becomes Super Admin |
| `GET /branches` | org member | | `200 [{ id, code, name, city, state, status }]` |
| `GET /permissions` | org member | | `200` permission catalogue |

### Roles, members, invitations

| Method & path | Access | Body | Result |
| --- | --- | --- | --- |
| `GET /roles`, `GET /roles/:id` | `settings.roles` or `staff.credentials` | | role(s) with `permissions`, `branchIds`, `users`, `version` |
| `POST /roles` | `settings.roles` | `name, category, scope, status, description?, permissions?, branchIds?` | `201` role |
| `PATCH /roles/:id` | `settings.roles` | `version` + any role fields | `200` role; `409 VERSION_CONFLICT` if someone else saved first |
| `GET /members` | `settings.roles` or `staff.credentials` | | members with user and roles |
| `PUT /members/:id/roles` | `settings.roles` | `roleIds` | `200` member |
| `PATCH /members/:id` | `settings.roles` | `status: 'active' \| 'suspended'` | `200` member |
| `GET /invitations` | `settings.roles` or `staff.credentials` | | invitations with status |
| `POST /invitations` | `settings.roles` or `staff.credentials` | `email, roleIds` | `201`; emails a single-use link |
| `DELETE /invitations/:id` | `settings.roles` or `staff.credentials` | | `204` |
| `POST /invitations/preview` | public | `token` | `200 { email, organisation, invitedBy, roles, expiresAt, accountExists }` |
| `POST /invitations/accept-new` | public | `token, fullName, password` | `201`; creates a verified account and joins |
| `POST /invitations/accept` | signed in | `token` | `200`; joins with the signed-in account (email must match) |

### Patients

All patient routes send `X-Org-Id`. Patients are organisation-wide records. A therapist without `bookings.create`
only sees patients booked with them; anyone else with `patients.view` sees the whole directory.

| Method & path | Access | Body / query | Result |
| --- | --- | --- | --- |
| `GET /patients` | `patients.view` | `query?, status?, gender?, branchId?, department?, visitWithinDays?, page?, pageSize? (≤100)` | `{ data: patients, meta: { page, pageSize, total } }` |
| `GET /patients/duplicates` | `patients.create` or `patients.edit` | `mobile, excludeId?` | patients registered with that mobile number |
| `GET /patients/:id` | `patients.view` | | patient with `homeBranch` and `lastVisit` |
| `POST /patients` | `patients.create` | patient fields + `confirmedNotDuplicate` | `201`; `409 POSSIBLE_DUPLICATE` when the mobile number is already registered |
| `PATCH /patients/:id` | `patients.edit` | patient fields + `version` | `200`; `409 PATIENT_CHANGED` if someone else saved first |
| `PATCH /patients/:id/status` | `patients.edit` | `status: 'active' \| 'inactive', note?` | `200` |

### Therapists and slots

| Method & path | Access | Body / query | Result |
| --- | --- | --- | --- |
| `GET /practitioners` | `bookings.view`, `bookings.create` or `bookings.assign` | `status?, branchId?` | therapists with weekly `availability` |
| `GET /practitioners/candidates` | `bookings.assign` | | active members without a therapist profile |
| `GET /practitioners/:id` | as list | | therapist |
| `GET /practitioners/:id/slots` | `bookings.create` or `bookings.reschedule` | `branchId, from (YYYY-MM-DD), days? (≤62), excludeAppointmentId?` | per day: `slots: [{ time, state: available \| booked \| past }]` |
| `POST /practitioners` | `bookings.assign` | `membershipId, displayName, credentials?, specialty, department, room?, slotMinutes` | `201` |
| `PATCH /practitioners/:id` | `bookings.assign` | profile fields + `status` | `200` |
| `PUT /practitioners/:id/availability` | `bookings.assign` | `windows: [{ branchId, weekday (0=Sun), start 'HH:MM', end 'HH:MM' }]` | `200`; replaces the weekly schedule (booked appointments keep their times) |

### Appointments

Status changes are separate actions; the server checks each transition
(`pending → confirmed → arrived → in_progress → completed`; `cancelled` and `no_show` only before arrival).
Times are in `CLINIC_TIMEZONE` (default `Asia/Kolkata`). Therapists without `bookings.create` see only their own appointments.

| Method & path | Access | Body / query | Result |
| --- | --- | --- | --- |
| `GET /appointments` | `bookings.view` | `patientId?, practitionerId?, branchId?, date?, status?, page?, pageSize? (≤200)` | `{ data, meta }`; a `date` lists that day earliest first, otherwise newest first |
| `GET /appointments/:id` | `bookings.view` | | appointment with `events` (history) |
| `POST /appointments` | `bookings.create` | `patientId, practitionerId, branchId, date, time, type, channel, status ('pending' \| 'confirmed'), reason, internalNote?, notifyWhatsapp, notifySms, arrivedNow?, waitingQueue?` | `201`; `409 SLOT_TAKEN`, `PATIENT_DOUBLE_BOOKED`, `DUPLICATE_BOOKING`; `422 SLOT_NOT_AVAILABLE`, `SLOT_IN_PAST`, `PATIENT_INACTIVE` |
| `POST /appointments/:id/confirm` | `bookings.create` | | `200` |
| `POST /appointments/:id/check-in` | `bookings.create` | `note?` | `200`; issues a daily queue token (A-01…); only on the appointment day |
| `POST /appointments/:id/start` | `clinical.write` | | `200` |
| `POST /appointments/:id/complete` | `clinical.write` | | `200` |
| `POST /appointments/:id/reschedule` | `bookings.reschedule` | `date, time, reason, note (≥10 chars)` | `200`; same appointment, history keeps the old time |
| `POST /appointments/:id/cancel` | `bookings.cancel` | `reason, note (≥10 chars)` | `200` |
| `POST /appointments/:id/no-show` | `bookings.cancel` | `reason, note (≥10 chars)` | `200`; only after the appointment time |

### Staff

| Method & path | Access | Body / query | Result |
| --- | --- | --- | --- |
| `GET /staff` | `staff.view` | `query?, type?, department?, branchId?, status? (active, draft, inactive, on_leave), page?, pageSize?` | `{ data, meta }` |
| `GET /staff/summary` | `staff.view` | | counts by type and status, departments |
| `GET /staff/:id`, `GET /staff/:id/history` | `staff.view` | | record with branches, account and therapist profile; its audit history |
| `POST /staff`, `PATCH /staff/:id` | `staff.create` | person fields (+ `version` on update) | doctors need council, number and a qualification unless saved as draft |
| `PUT /staff/:id/branches` | `staff.create` | `branchIds, primaryBranchId` | |
| `POST /staff/:id/invite` | `staff.credentials` | `email, roleIds` | `result: 'invited'` (record links when accepted) or `'linked'` (existing member) |
| `GET /staff/:id/attendance` | `staff.view` | `month (YYYY-MM), branchId?` | records with corrections, counts |
| `POST /staff/:id/attendance` | `staff.attendance` | `branchId, date, status, time?, checkOutTime?, note?` | `409 ATTENDANCE_EXISTS` for a second record that day |
| `PATCH /staff/:id/attendance/:recordId` | `staff.attendance` | `status, time?, checkOutTime?, reason (≥10), version` | correction kept in history; `checkOutTime: null` removes it, leaving it out keeps it |
| `GET /me/attendance/today` | any member | | own branches, today’s records and `open` shifts that can be checked out |
| `POST /me/attendance/check-in` | any member | `branchId` | server time; late after 15 minutes past own hours; `409 ATTENDANCE_EXISTS`, `409 CHECK_OUT_FIRST` |
| `POST /me/attendance/check-out` | any member | `recordId` | own record, within 16 hours of check-in; `409 ALREADY_CHECKED_OUT`, `422 CHECK_OUT_CLOSED` |
| `GET /staff/:id/leaves` | `staff.view` | | |
| `POST /staff/:id/leaves` | `staff.leave` | `kind, title, startDate, endDate, startTime?, endTime?, branchId?, reason` | `{ leave, affectedAppointments }` |
| `DELETE /staff/:id/leaves/:leaveId` | `staff.leave` | | cancels it; slots reopen |

### Clinical

Reading needs `clinical.read`, writing `clinical.write`; both follow the patient scope (a therapist without
booking rights only sees patients booked with them).

| Method & path | Body / query | Result |
| --- | --- | --- |
| `GET /patients/:id/chart` | | encounters, vitals, diagnoses, allergies, alerts, notes |
| `GET /clinical/worklist` | `date` | today's appointments with their encounter, open encounters, serious alerts, `me.practitionerId` |
| `POST /encounters` | `{ appointmentId }` or `{ patientId, branchId, type, reason }` | starts the appointment and opens the encounter in one transaction |
| `PATCH /encounters/:id` | `chiefComplaint, subjective, objective, assessment, plan, version` | only while in progress |
| `POST /encounters/:id/sign` | | needs a complaint and a diagnosis; locks it, files the note, completes the appointment |
| `POST /patients/:id/vitals`, `/diagnoses`, `/allergies`, `/alerts` | entry fields (`encounterId?` must be open) | a severe allergy also raises a critical alert |
| `POST /diagnoses/:id/resolve` | | |
| `POST /alerts/:id/acknowledge`, `/resolve` | `disposition, justification (≥10)` for acknowledge | |
| `POST /notes/:id/addenda` | `text (≥10)` | |

The chart (`GET /patients/:id/chart`) also returns `prescriptions`, `orders`, `referrals` and `carePlans`; the
worklist adds `ordersAwaitingReview` and `followUpsDue`. Every change below needs `clinical.write`:

| Method & path | Body | Rules |
| --- | --- | --- |
| `POST /patients/:id/prescriptions` | `encounterId` or `branchId`, `indication`, `precautionAcknowledged`, `items[]` | `422 ALLERGY_CONFLICT` when a drug class matches an allergy; `422 PRECAUTION_REQUIRED` for an NSAID with BP ≥ 130/80 unless acknowledged; quantity is worked out on the server |
| `POST /prescriptions/:id/discontinue` | `reason (≥10)` | only while active |
| `POST /patients/:id/orders` | `encounterId` or `branchId`, `indication`, `items[]` | any laboratory item makes it a lab order; non-routine priority makes it urgent |
| `POST /orders/:id/collect` | `note?` | lab orders only, from `ordered` |
| `POST /orders/:id/result` | `summary, flag (normal, abnormal, critical)` | abnormal or critical raises a chart alert |
| `POST /orders/:id/review` | `outcome, note (≥10)` | resolves the result's alerts in the same transaction |
| `POST /orders/:id/cancel` | `reason (≥10)` | only before a result |
| `POST /patients/:id/referrals` | `direction` (`outgoing`: `targetPractitionerId` or `facility`; `incoming`: `clinician`, `facility`), `priority`, `model`, `specialty`, `indication`, `narrative` | the response window comes from the priority |
| `POST /referrals/:id/follow-up`, `/reroute` | outcome, method, representative, staff, notes | outgoing referrals still waiting for a response |
| `POST /referrals/:id/triage` | `decision (accept, decline)` | received referrals, once |
| `POST /patients/:id/care-plans` | title, category, `leadPractitionerId`, rationale, dates, diagnoses, goals, interventions | dates must be in order |
| `POST /care-plans/:id/reviews` | `mode (save, complete, escalate)`, observation, goal statuses, adherence, `nextReview`, `version` | compliance and status are worked out on the server; completing needs every goal rated, a later review date and any worsening goal escalated; escalating raises an alert |

### Incidents

| Method & path | Access | Notes |
| --- | --- | --- |
| `POST /incidents` | any member | severity 1–5; actions required from 4; level 5 with a patient raises a critical alert; `anonymous: true` stores no reporter and audits without actor or connection details |
| `GET /incidents` | `clinical.read` | `page?, pageSize?` |

### Billing & finance (`/v1/billing`)

Every finance permission (`accounting.*`) opens the ledger. They are organisation-wide by design: a branch-scoped
role can never hold them. Amounts are rupees with at most two decimals; the server works in whole paise.

| Method & path | Access | Body / rules |
| --- | --- | --- |
| `GET /billing/ledger` | any `accounting.*` | `patientId?`. Branches, patients with finance records, services, settings, charges, invoices, payments with allocations, refunds, and (organisation-wide only) statement imports, lines and exceptions |
| `POST /billing/services`, `PATCH /billing/services/:id` | `accounting.invoices` | code (unique, upper-cased), name, category, price, `taxTreatment` (`exempt`, `no_tax`, `taxable`, `not_configured`), `taxConfig`, `prices[]` (branch, optional override); an active service needs a tax decision and a branch. PATCH takes `{ version, service }` |
| `POST /billing/services/:id/status` | `accounting.invoices` | `status`, `reason` (needed to deactivate), `version`; activation re-runs the checks |
| `PUT /billing/settings` | `accounting.invoices` | model, `cashEnabled`, `bankEnabled`, `upiEnabled` (at least one), policies, document defaults, `version` (`null` on the first save) |
| `POST /billing/charges`, `PATCH /billing/charges/:id` | `accounting.invoices` | patient, service, payer, model, quantity, discount, `confirm`; `422 SERVICE_INCOMPLETE` when confirming a service without a price or tax decision; only drafts change |
| `POST /billing/invoices` | `accounting.invoices` | patient, payer, model, dates, `discountPct?` (replaces each line's), `chargeIds[]` (unbilled only, `409 CHARGE_NOT_BILLABLE` otherwise), `items[]` (catalogue services) |
| `POST /billing/payments` | `accounting.payments` | patient, amount, channel, payer, `purpose` (`charges`, `advance`), `txnReference` (all but cash), `allocations[]`; `422 METHOD_DISABLED`, `409 DUPLICATE_PAYMENT` (same channel and reference) |
| `POST /billing/payments/:id/allocations` | `accounting.payments` | `invoiceId`, `amount` ≤ the payment's free credit and ≤ the invoice balance |
| `POST /billing/refunds` | `accounting.payments` | payment, amount, reason, method, internal reference, `releasesAllocations` |
| `POST /billing/refunds/:id/approve`, `/reject`, `/process`, `/fail` | `accounting.settlements` | `version`; reject and fail need a note; process needs the bank / gateway `outcomeReference` |
| `POST /billing/statements` | `accounting.payments` | `source`, `fileName`, `csv` (see below) |
| `POST /billing/statement-lines/:id/confirm`, `/reject` | `accounting.payments` | a suggested match counts only once confirmed; rejecting it raises an exception |
| `POST /billing/exceptions/:id/review`, `/evidence`, `/resolve` | `accounting.payments` | review assigns the exception to you; resolving needs a resolution type, a note and the evidence checked |

Rules the server enforces on every change:

- **Balances and locks.** Allocating, refunding and processing lock the payment (and invoice) rows first, so two
  cashiers cannot spend the same credit. A pending or approved refund holds its amount until it is processed,
  rejected or fails.
- **Refunds that take back applied money.** A refund with `releasesAllocations` may exceed the free credit; when it
  is processed, allocations are released newest invoice first and those invoices show a balance again.
- **Billing configuration.** Switched-off payment methods are refused. "Require full payment" refuses an allocation
  that leaves part of an invoice unpaid. "Apply to the oldest invoice first" applies a payment against charges with
  no allocation chosen. "Apply to the next invoice" spends the patient's unallocated credit when an invoice is issued.
- **Numbering.** CHG-, INV-, PAY-, REC-, ALC-, RFD-, IMP- and EXC- numbers come from per-organisation, gap-free counters.

#### Statement CSV

A header row is required; names are matched case-insensitively.

| Column | Required | Accepted headers | Format |
| --- | --- | --- | --- |
| Date | yes | `date`, `transaction date`, `txn date`, `value date` | `2026-11-17`, `17/11/2026` or `17-11-2026` |
| Reference | yes | `reference`, `ref`, `reference no`, `utr`, `transaction id`, `txn id`, `payment id` | up to 120 characters, unique in the file |
| Amount | yes | `amount`, `credit`, `credit amount`, `amount (inr)` | positive; `₹` and commas allowed (`1,500.50`) |
| Time | no | `time`, `transaction time`, `txn time` | `HH:MM` |
| Narration | no | `narration`, `description`, `remarks`, `details` | free text |

A file with any unreadable row is refused whole (`422 STATEMENT_INVALID`, one detail per row), at most 5,000 lines
and 1 MB. Lines already imported from the same source are skipped. Each new line is then matched: by the payment's
transaction reference (in the reference or the narration) and amount → matched; same reference, different amount →
"Amount mismatch" exception; already matched elsewhere → "Duplicate source line"; no reference but exactly one
unmatched non-cash payment of that amount on that day → a suggestion to confirm; otherwise "Missing ClinicOS record".

### Online payments (`/v1/online-payments`, `/v1/payment-gateway`, `/v1/patient/payments`, `/v1/webhooks/razorpay`)

Patients pay for a visit through Razorpay while booking in the app. Each organisation connects its own Razorpay
account; its key secret and webhook secret are encrypted with `MESSAGING_SECRET_KEY` and never returned, and no secret
is ever sent to an app. Money taken at the clinic stays in the billing ledger and is never counted here.

| Endpoint | Permission | Does |
| --- | --- | --- |
| `GET`, `PUT`, `DELETE /v1/payment-gateway` | `settings.organisation` | Reads, saves (and checks with Razorpay) or disconnects the account. A blank secret keeps the saved one; shows the webhook address and when a signed webhook last arrived. Live keys are `422 LIVE_MODE_OFF` until `RAZORPAY_LIVE_MODE=true` |
| `GET /v1/online-payments`, `/summary`, `/export`, `/:id` | `accounting.payments` | Transactions with search (patient, MRN, transaction, order, payment or booking ID), filters (`from`, `to`, `branchId`, `method`, `status`, `refund`, `mode`) and sorting by date or amount; totals by branch and method; up to 5,000 rows to export; one transaction with its refunds and history. Shows the connected keys' mode unless `mode` says otherwise, so test payments never add to live totals |
| `POST /v1/online-payments/:id/sync` | `accounting.payments` | Asks Razorpay about the payment and its refunds now |
| `POST /v1/online-payments/:id/refunds` | `accounting.payments` and `accounting.settlements` | Full or partial refund through Razorpay. `alreadyRefunded` is what the person saw; a different figure is `409 REFUNDS_CHANGED`, so a double click cannot refund twice |
| `POST /v1/patient/appointments` with `payment: "online"` | patient | Holds the time for 15 minutes and creates the Razorpay order from the clinic's price plus GST. Without `payment` the visit is booked at once, to be paid at the clinic |
| `GET /v1/patient/payments`, `GET /:id` | patient | The account's payments; one payment with its receipt and, while it can still be paid, what checkout needs |
| `POST /v1/patient/payments/:id/verify`, `/sync`, `/cancel` | patient | Checks checkout's signature against the stored order and reads the payment from Razorpay; asks Razorpay what happened when checkout gave no result; gives up and frees the slot |
| `POST /v1/webhooks/razorpay/:token` | none (Razorpay) | Checked against `X-Razorpay-Signature`; each `x-razorpay-event-id` is applied once |

A visit is confirmed only when Razorpay reports the payment captured, for this order and at least its amount. The app's
callback, the webhooks and a worker (every 30 seconds, `RAZORPAY_WORKER`) all lead to the same step under a lock on the
transaction, so whichever arrives first records it and the rest change nothing. The worker also frees slots nobody
paid for (up to 12 minutes later if the bank is still deciding), and keeps looking for late payments for a day. Money
that arrives after the slot was released gives the visit back if the time is still free; otherwise the transaction is
marked for review, and staff rebook or refund. Nothing is refunded automatically, including when a paid visit is
cancelled.

A paid transaction adds a payment (channel `Gateway`) with a receipt number to the billing ledger, and each online
refund is also a ledger refund. A refund counts only once Razorpay reports it processed. It is stored before it is sent
and carries an idempotency key, so a lost answer never causes a second one. Refunds made in the Razorpay dashboard are
recorded when their webhook arrives.

**Setting it up.** In the Razorpay dashboard (test mode first): create API keys; add a webhook with the address shown in
Online Transactions › Payment gateway, a secret of at least 16 characters, and the events `payment.authorized`, `payment.captured`,
`payment.failed`, `order.paid`, `refund.created`, `refund.processed` and `refund.failed`; then enter the key ID, key
secret and webhook secret in the admin panel and turn online payment on. Test-mode payments are written to the ledger
too, marked `TEST MODE`, so test with a separate organisation rather than a clinic's real books.

### Inventory & pharmacy (`/v1/inventory`, `/v1/pharmacy`)

`inventory.view` or `pharmacy.view` reads; `inventory.manage` runs the stores; `pharmacy.dispense` dispenses and
works the pharmacy. A branch-scoped role only acts on locations in its branches. Every change that can race takes a
`version` and returns `409` if the record changed in the meantime.

| Method & path | Access | Body / rules |
| --- | --- | --- |
| `GET /inventory/state` | `inventory.view` or `pharmacy.view` | branches, locations, items, suppliers, batches, the newest 1,000 movements, requests (with reserved batches), transfers, orders, receipts, adjustments, cases, members, and (with a pharmacy permission) the dispensing queue |
| `POST /inventory/items`, `PATCH /inventory/items/:id` | `inventory.manage` | code (unique), name, category, units, levels, unit price, schedule, `medicineCode` + `strength`, suppliers |
| `POST /inventory/locations`, `PUT /inventory/locations/:id/active` | `inventory.manage` | code, name, kind (`store`, `pharmacy`), branch |
| `POST /inventory/suppliers`, `PATCH /inventory/suppliers/:id`, `PUT /inventory/suppliers/:id/active` | `inventory.manage` | supplier details; deactivating needs a reason |
| `POST /inventory/requests`, `PATCH /inventory/requests/:id`, `POST /inventory/requests/:id/cancel` | `inventory.manage` or `pharmacy.dispense` | location, priority, required-by date, reason, `lines[]` |
| `POST /inventory/requests/:id/review` | `inventory.manage` | approve (in full or part) or reject; approving reserves store batches, earliest expiry first |
| `POST /inventory/requests/:id/transfer` | `inventory.manage` | moves the reserved batches onto a transfer |
| `POST /inventory/transfers`, `PATCH /inventory/transfers/:id`, `/dispatch`, `/cancel` | `inventory.manage` | from / to location (different), `lines[]` by batch; dispatching takes the stock out of the source |
| `POST /inventory/transfers/:id/receive` | `inventory.manage` or `pharmacy.dispense` | `received[]` per line; stock is posted at the destination |
| `POST /inventory/orders` | `inventory.manage` | supplier, store, expected date, `lines[]` (one per item) |
| `POST /inventory/receipts`, `PUT /inventory/receipts/:id` | `inventory.manage` | `mode` (`draft`, `record`, `post`); outside a draft, batch quantities must add up to the accepted units |
| `POST /inventory/receipts/:id/resolve`, `/post` | `inventory.manage` | a receipt with unresolved discrepancies cannot be posted; the order closes when fully received or closed as short |
| `POST /inventory/adjustments`, `PUT /inventory/adjustments/:id` | `inventory.manage` | `mode` (`draft`, `post`, `reject`), batch, non-zero change, reason, evidence; a change cannot take a batch below its reserved and quarantined units |
| `POST /pharmacy/prescriptions/:id/dispense` | `pharmacy.dispense` | pharmacy location, `quantities` by prescription item, `registerConfirmed`, `consentConfirmed` |
| `POST /pharmacy/cases`, `POST /pharmacy/cases/:id/decide` | `pharmacy.dispense` (decide also `inventory.manage`) | report a return or discrepancy; decide `restock`, `reject` or `resolve` (optionally with an adjustment) |

Dispensing rules:

- **Matching.** A prescription line is matched to the active stock item with the same `medicineCode` and `strength`.
  A line with no match cannot be dispensed until the item master has one.
- **Safety.** The prescription is locked first, so two pharmacists cannot dispense it twice. A medicine whose drug
  class is in the patient's recorded allergies is refused. A Schedule H1 medicine needs `registerConfirmed` and
  `consentConfirmed`.
- **Stock.** Units come from the pharmacy's batches, earliest expiry first; expired, reserved and quarantined units
  are never used. The prescription is completed when nothing remains to dispense.
- **Numbering.** SR-, TR-, PO-, GRN-, DSC-, ADJ-, DSP- and RET- / DIS- numbers come from per-organisation,
  gap-free counters.

### Payroll (`/v1/payroll`)

Every route needs `staff.payroll`, a locked permission only organisation-wide system roles hold. Amounts are rupees with at
most two decimals and rates are percentages; the server works in paise and basis points. Changes that can race take a
`version` and return `409 STALE_RECORD` if the record changed in the meantime.

| Method & path | Body / rules |
| --- | --- |
| `GET /payroll/state` | rules, branches, staff with their pay profiles, the open run with every line worked out from the records (and its blockers), processed runs with their payslips, adjustments, advances and recent activity |
| `PUT /payroll/settings` | `epfEnabled`, `epfRate`, `epfCap` (0 for none), `esicEnabled`, `esicRate`, `esicCeiling`, `ptEnabled`, `ptState`, `ptSlabs[]` (`above`, `amount`), `tdsEnabled`, `tdsRate`, `payDay` (1–28), `version` (`null` the first time) |
| `POST /payroll/profiles`, `PATCH /payroll/profiles/:id` | `staffId` (create only), `employment` (`full_time`, `part_time`, `contract_locum`, `consultant`), `model` (`monthly`, `visit`, `shift`, `hourly`), `rate`, `bankName`, `ifsc`, `accountLast4`, `active`; changing bank details clears their verification |
| `POST /payroll/profiles/:id/verify-bank` | `version` |
| `POST /payroll/cycles` | `month` (`YYYY-MM`, not in the future); `409 CYCLE_OPEN` while another run is open, `409 CYCLE_EXISTS` for a month already run. Everyone active with an active pay profile joins the run |
| `PUT /payroll/cycles/:id/scope` | `branchIds[]`, `employment[]` (empty = all), `version` |
| `POST /payroll/cycles/:id/include` | `entryIds[]`, `included` |
| `PATCH /payroll/entries/:id` | `status` (`ready`, `needs_review`, `on_hold`), `statusNote`, `entered` (paid days or units; `null` goes back to the records), `enteredReason` (required when replacing a figure from the records), `version` |
| `POST /payroll/cycles/:id/approve` | `version`; `409 RUN_BLOCKED` with one detail per open issue |
| `POST /payroll/cycles/:id/process` | `version`; fixes the payslips (PSL- numbers), records advance instalments, marks adjustments paid; `409 RUN_CHANGED` if the figures differ from the approved ones |
| `POST /payroll/entries/:id/payment` | `reference` (the transfer's UTR), `version`; once per payslip of a processed run |
| `POST /payroll/adjustments` | `staffId`, `month`, `direction`, `category` (one of that direction's), `label`, `amount`, `reason`, `documentRef?` |
| `POST /payroll/adjustments/decide` | `ids[]`, `decision` (`approved`, `rejected`), `comment` (required to reject) |
| `POST /payroll/advances` | `staffId`, `source` (`Admin created` is approved by raising it and needs `method` and `disbursalDate`; `Employee request` waits for approval), `principal`, `installments` (1–12), `startMonth`, `category`, `notes` |
| `POST /payroll/advances/:id/action` | `action` (`approve`, `reject`, `disburse`, `acknowledge`), `note` (required to reject), `version` |

How a run pays:

- **Paid days and units.** Monthly salaries are prorated by the days of the month not marked absent in attendance (a
  person at two branches counts once a day; leave is paid, unpaid leave is entered as a deduction). Per-visit pay counts
  the completed appointments of the person's linked login. Shifts and hours are entered in the run. Any figure from the
  records can be replaced with a reason, which is kept on the line.
- **Order of calculation.** Gross, plus approved additions, less approved deductions; statutory deductions on that total
  (TDS for consultants and contract locums, EPF, PT and ESIC for everyone else, as the settings say); then one instalment
  from each active advance whose first month has come. Approved adjustments of the run's month or earlier are paid by the
  first processed run that includes the person.
- **Approval.** Every included line must be marked ready, have verified bank details and its units entered, and no
  adjustment for it may be pending. Changing a line, the scope, a pay profile, the rules or an adjustment withdraws an
  approval. Attendance or appointments can change without touching the run, so processing works the figures out again
  and withdraws the approval if they differ.
- **Advances.** At most twice the monthly base outstanding (the salary for monthly pay, the latest processed gross
  otherwise), each instalment at most 35% of it. An advance is recovered only once active and is settled by its last
  instalment.
- **Payments.** No money moves from ClinicOS. Release the transfers through the bank, then record each one's reference.
- **Numbering.** PAY-YYYY-MM per run; PSL-, PAD- and ADV- numbers come from per-organisation, gap-free counters.

### Reports (`/v1/reports`)

Needs `reports.view`. Branches follow the person's role: an organisation-wide role sees every branch, a branch-scoped
role only its own.

| Method & path | Query / rules |
| --- | --- |
| `GET /reports/operations` | `from`, `to` (clinic-local dates, inclusive, at most a year), `branchId?` (`403 BRANCH_OUT_OF_SCOPE` outside the role). Appointments starting in the period with their status now: completed, cancelled, no-show and not yet closed, by 7-day window; how many were rescheduled; the check-in → consultation-start wait; rebooking within 7 days; therapist utilization; completed visits by appointment type; and the permitted branches |

How the measures are worked out:

- **No-show rate** divides no-shows by completed plus no-show appointments, the ones whose attendance can be judged.
- **Wait** is the mean of check-in to the consultation's start event, over completed visits that have both.
- **Rebooking** counts a cancellation or no-show as replaced when the same patient books again within 7 days of it;
  events less than a week old are reported apart. Bookings are not linked to the appointment they replace.
- **Utilization** sets the booked length of completed appointments against the therapists' weekly consulting windows at
  the branches in scope, less scheduled leave and blocks, over the days of the period that have passed.

### Dashboard (`/v1/dashboard`)

Needs `dashboard.view`. One clinic-local day across the branches the person's role covers. Each part is included
only when the person also holds the permission for the records behind it; otherwise it is `null`.

| Method & path | Query / rules |
| --- | --- |
| `GET /dashboard` | `date?` (today or one of the 6 days before it; `400 DATE_IN_FUTURE`, `400 DATE_TOO_OLD`), `branchId?` (`403 BRANCH_OUT_OF_SCOPE` outside the role) |

| Part | Permission | What it holds |
| --- | --- | --- |
| `appointments` | `bookings.view` | The day's appointments by status (cancelled ones are not counted as scheduled), no-show rate, check-in → start wait, no-shows not yet rebooked, and morning / afternoon sessions split at 14:00 |
| `collections`, `refunds` | `accounting.payments` | Money received, its digital share and the same weekday a week earlier; refunds processed on the day and refunds awaiting approval |
| `outstanding` | `accounting.invoices` | Invoice balances now, by payer |
| `reconciliation` | `accounting.settlements`, organisation-wide role | Statement lines awaiting confirmation and open exceptions |
| `orders` | `clinical.read` | Results awaiting clinician review, urgent and flagged |
| `lowStock` | `inventory.view` | Items below the reorder level at a store or the safety level at a pharmacy (the inventory screens' rule) |
| `team` | `staff.view` | Active staff at the branches and their attendance for the day; whole-day leave counts as leave |
| `approvals` | `staff.attendance`, `staff.payroll` | Attendance not yet marked; payroll adjustments and advances awaiting a decision |
| `locations` | as above | Appointments, collections and items needing attention per branch |
| `activity` | organisation-wide role | The latest operational audit entries (payments, appointments, dispensing, results, attendance and so on) with the names they refer to |
| `setup` | `settings.organisation` | Configuration steps, each done once its records exist |

### Alerts (`/v1/alerts`)

Open to every member of the organisation; it feeds the header's alerts. `branchId?` narrows it like the dashboard
(`403 BRANCH_OUT_OF_SCOPE`, `404` for an unknown branch). Only items with something outstanding are listed, each as
`{ id, count }`, and each needs the same permission as the matching dashboard part. There is no read / unread
state: an item leaves the list once it is handled.

| Item | Permission | Counts |
| --- | --- | --- |
| `waiting` | `bookings.view` | Patients checked in today and not yet called in |
| `results` | `clinical.read` | Results awaiting review (`urgent` alongside) |
| `low_stock` | `inventory.view` | Items below their level, by the dashboard's rule |
| `reconciliation` | `accounting.settlements`, organisation-wide role | Statement lines awaiting confirmation plus open exceptions |
| `refunds` | `accounting.payments` | Refunds awaiting approval |
| `attendance` | `staff.attendance` | Active staff without attendance marked today |
| `payroll` | `staff.payroll` | Payroll adjustments and advances awaiting a decision |
| `lead_follow_ups` | `growth.leads` | Lead follow-ups that are overdue or due before the end of today |

### Leads (`/v1/leads`)

Enquiries from people who are not (yet) patients. Reading needs `growth.view`; adding, editing, recording
follow-ups and converting need `growth.leads`. Every request is limited to the member's branches: a lead elsewhere is
a `404`, and choosing a branch outside the role is `403 BRANCH_OUT_OF_SCOPE`. Times are entered and returned in the
clinic zone (`CLINIC_TIMEZONE`); a lead's `dueState` is `overdue`, `due_today`, `upcoming` or `none`.

| Endpoint | Does |
| --- | --- |
| `GET /v1/leads` | Register: `q`, `stage`, `source`, `ownerId`, `due` (`overdue`, `due_today`, `upcoming`, `open`), `branchId`, `from`/`to` (recorded date), `sort` (`follow-up`, `newest`, `name`), paging. `meta.summary` counts every lead in scope by stage, plus overdue and due today |
| `GET /v1/leads/:id` | One lead with its activity history and, once converted, the patient's first appointment and first completed visit since conversion (for roles with `bookings.view`) |
| `GET /v1/leads/owners` | Members who may own a lead: an active login holding `growth.leads`, with the branches they cover (`branchId?` narrows it) |
| `GET /v1/leads/duplicates` | Other leads in scope with the same `mobile` |
| `GET /v1/leads/performance` | For leads recorded `from`–`to`: totals by source and stage, how many converted, booked an appointment on or after conversion, and completed one; the same per campaign (`byCampaign`) and how many have no campaign (`untagged`) |
| `POST /v1/leads` | Records a lead (`LD-000001`), optionally against a campaign (`campaignId`). Another lead with the same mobile is `409 POSSIBLE_DUPLICATE` unless `confirmedNotDuplicate`; the owner must cover the branch (`422 OWNER_NOT_ELIGIBLE`) |
| `PATCH /v1/leads/:id` | Edits contact details, branch, owner and stage (`version` required, `409 LEAD_CHANGED` if stale). Converted is reached only by converting; closing ends the open follow-up. A campaign can be added once; moving it to another is `422 CAMPAIGN_LOCKED`, and an empty `campaignId` keeps it |
| `POST /v1/leads/:id/interactions` | Logs a call, message or visit (not in the future) and `keep`s, `complete`s or `reschedule`s the open follow-up (a reschedule needs the next action, date and reason) |
| `POST /v1/leads/:id/disposition` | Re-engagement: `defer` to a later contact, or close as `unresponsive` / `not_interested` |
| `POST /v1/leads/:id/convert` | Links a patient the member can see (also needs `patients.view`). No appointment is booked |
| `POST /v1/leads/:id/convert/new-patient` | Registers the patient (the `POST /v1/patients` body plus `leadVersion`, also needs `patients.create`) and converts the lead in the same transaction |

Every change adds an entry to the lead's activity history (who, when, old → new values) and the audit log.

### Messaging (`/v1/messaging`, `/v1/conversations`, `/v1/webhooks`)

WhatsApp (Meta Cloud API), SMS (MSG91 Flow, DLT templates) and email (any SMTP server). Each organisation connects its
own accounts; the credentials are encrypted with AES-256-GCM using `MESSAGING_SECRET_KEY` and never returned.

| Endpoint | Permission | Does |
| --- | --- | --- |
| `GET`, `PUT /v1/messaging/channels/:channel`, `DELETE` | `settings.organisation` | Lists, saves (and checks with the provider) or disconnects WhatsApp, SMS or email. A blank secret keeps the saved one. Shows the webhook address and verify token |
| `GET`, `POST`, `PATCH /v1/messaging/templates` | read `growth.view`, change `growth.manage` | Versioned templates with `{{variables}}`. Approving a WhatsApp or SMS template needs the provider's template name / ID |
| `GET`, `POST /v1/messaging/consents` | read `growth.view`, record `growth.leads` or `growth.manage` | Append-only permission per address and channel; the latest entry wins |
| `GET /v1/conversations`, `GET /:id` | `growth.view` | Inbox and thread. Branch-limited roles see their branches; conversations not yet linked to a branch are for organisation-wide roles |
| `POST /v1/conversations` | `growth.manage` | Opens (or reuses) the conversation with a lead's or patient's mobile / email on a channel |
| `PATCH /:id`, `POST /:id/link`, `POST /:id/notes` | `growth.leads` or `growth.manage` | Status, read state and owner; link an unknown contact to a lead or patient; internal notes |
| `POST /v1/conversations/:id/messages` | `growth.manage` | Queues a message after every check (below) |
| `GET /v1/messaging/messages`, `POST /:id/retry`, `POST /:id/resolve` | read `growth.view`, act `growth.manage` | Failed and unknown-outcome messages; retry a failed one; record what the provider shows for an unknown one |
| `GET /v1/messaging/stream?orgId=` | `growth.view` | Server-Sent Events saying which conversation or message changed (no content), for the conversations the person may see |
| `GET`, `POST /v1/webhooks/whatsapp/:token`, `POST /v1/webhooks/msg91/:token` | none (provider callbacks) | Meta's subscription check, WhatsApp receipts and incoming messages (checked against `X-Hub-Signature-256`), MSG91 delivery reports |

Sending is refused (`422`) when the channel is not connected; the contact opted out (`CONSENT_WITHDRAWN`); a marketing
template has no recorded permission (`CONSENT_REQUIRED`; a `Reminder` to a patient may instead use their WhatsApp / SMS
notification setting); the template is not approved or has no provider reference; a variable is empty; or free text
is used outside a WhatsApp reply (within 24 hours of the contact's last message) or by SMS (`TEMPLATE_REQUIRED`).

Queued messages are sent by a worker in the API process (every 3 seconds; `MESSAGING_WORKER=false` turns it off).
Rows are claimed with `FOR UPDATE SKIP LOCKED`, so several instances never send one message twice. A temporary
provider error is retried after 1, 4, 9 and 16 minutes; a rejection fails the message; refused credentials also mark
the channel as needing attention; a timeout after sending is recorded as *unknown* and never resent until someone
records the outcome. Receipts only move a message forward (a late "delivered" never undoes "read"). A `STOP` reply
records an opt-out, `START` an opt-in.

Live updates use Postgres `NOTIFY` / `LISTEN` when `REALTIME_DATABASE_URL` (Neon's direct connection) is set, so
every API instance hears them; without it they reach the browsers connected to the same instance.

Not done yet: incoming SMS and email, email delivery receipts (SMTP only reports acceptance), and checking MSG91
credentials before the first send (MSG91 has no read-only check). The MSG91 delivery-report format accepted is
`requestId` plus `status` (`1` delivered, `2` / `16` failed, `8` submitted, or the words); confirm it against your
MSG91 webhook settings when connecting.

### Audiences, campaigns and workflows (`/v1/audiences`, `/v1/campaigns`, `/v1/workflows`)

Reading needs `growth.view`; every change, broadcast and workflow switch needs `growth.manage`. Branch-limited roles
work with records at their branches; audiences and workflows covering every branch are for organisation-wide roles.

| Endpoint | Does |
| --- | --- |
| `GET`, `POST /v1/audiences`, `GET`, `PATCH /:id` | Rules over leads (stage, source, interest, recorded within N days) and active patients (visited within / not for N days, age, gender), for one branch or all. Members are never stored. Changing the rules needs `changeNote` and adds an append-only version |
| `POST /v1/audiences/count` | How many leads and patients the rules (saved or not) match now, and per channel how many addresses have recorded permission, opted out, have no permission or no address |
| `GET`, `POST /v1/campaigns`, `GET`, `PATCH /:id` | Plans (`CMP-0001`) with channel, status, branch, owner, audience, budget, dates, call to action and landing page. A budget or status change needs `changeNote`; every change is kept in the campaign history. Details include spend, broadcasts and attribution |
| `GET /v1/campaigns/options`, `/owners` | Campaigns a lead can be recorded against; members holding `growth.manage` |
| `POST /v1/campaigns/:id/spend` | Spend entered by hand from an invoice or ad platform (a negative amount corrects an entry) |
| `POST /v1/campaigns/:id/broadcasts/preview` | For an approved template on the campaign's channel: who the audience reaches now, who is skipped and why, and an example message |
| `POST /v1/campaigns/:id/broadcasts` | Confirms a broadcast (`confirm: true` and the `expectedRecipients` shown; a different number now is `409 AUDIENCE_CHANGED`). The campaign must be Scheduled or Active |
| `POST /v1/campaigns/:id/broadcasts/:broadcastId/cancel` | Stops a scheduled or running broadcast; messages already queued still go |
| `GET`, `POST /v1/workflows`, `GET`, `PATCH /:id` | Sends one template a set time after an appointment is marked no-show, a lead is recorded and not converted, or a visit is completed. Edits need the workflow to be off (`409 WORKFLOW_ACTIVE`); `problems` lists what stops it being switched on |
| `POST /v1/workflows/:id/activate`, `/pause` | Switches it on (`confirm: true`; `422 WORKFLOW_NOT_READY` until the template is approved, its channel connected and every variable filled) or off |
| `GET /v1/workflows/runs` | Every event a workflow acted on: the queued message and its delivery, or the reason it was skipped (`problem=true` for exceptions) |

Attribution counts leads recorded against the campaign, those converted, those whose patient booked on or after
conversion and completed a visit, and (with `accounting.revenue`) invoices to those patients from the day they
converted.

Broadcasts and workflows send through the messaging queue with the same checks as the inbox (opt-out, recorded
permission for marketing, approved template, every variable filled) plus a limit on automated messages to one person
in 7 days (counting both). Neither sends between 9 pm and 9 am clinic time; a broadcast that reaches quiet hours stops
and carries on at 9 am. A broadcast works out its recipients when it starts and records each address once, so a
restart never sends twice; it stops if its audience rules or template changed since it was confirmed. A workflow acts
only on events falling due after it was switched on, records each event once, skips a patient who has booked again or
a lead already converted or closed, and pauses itself if its template or channel stops being usable. The worker runs
every 30 seconds with the messaging worker (`MESSAGING_WORKER`).

### Content, business profiles and reviews (`/v1/content`, `/v1/media`, `/v1/branch-profiles`, `/v1/reviews`, `/v1/integrations`)

Facebook Page and Instagram publishing goes through the Meta Graph API; reviews, replies, the description and special
hours go through the Google Business Profile APIs. Each organisation connects its own accounts on the Channels screen;
credentials are encrypted with `MESSAGING_SECRET_KEY` and never returned. Reading needs `growth.view`; drafting,
approving and syncing need `growth.manage`. **Every public post and review reply needs two people**: whoever submitted it
cannot approve it (`403 SECOND_PERSON_REQUIRED`, also a database CHECK).

| Endpoint | Does |
| --- | --- |
| `GET`, `PUT /v1/integrations/:provider`, `DELETE` | Meta (`pageId`, `instagramAccountId?`, `pageAccessToken`) or Google (`accountId`, `clientId`, `clientSecret`, `refreshToken`), checked with the provider on save (`settings.organisation`). `GET /v1/integrations/google/locations` lists the Google locations for linking branches |
| `POST /v1/media` | Uploads a post image as the raw body (`Content-Type` JPEG, PNG or WebP, at most 5 MB, checked by its bytes). `GET /v1/media/:id?orgId=` shows it in the admin panel; Meta fetches it from `/v1/media/public/:id` with a signed link that expires after an hour |
| `GET`, `POST /v1/content`, `GET`, `PATCH /:id` | Posts (`CNT-0001`) for Facebook and/or Instagram with caption, call to action, link, alt text, image and intended time. Only a draft can be edited (`409 CONTENT_LOCKED`) |
| `POST /v1/content/:id/submit`, `/decision`, `/withdraw` | Submit with a time (Instagram needs an image); a second person approves (needs Meta connected, and `PUBLIC_API_URL` for images) or sends it back with a note; withdraw back to draft before anything is published |
| `POST /v1/content/:id/retry`, `/publications/:target/resolve` | Publish again only the networks that failed; record what the Page shows for a network whose outcome is unknown |
| `GET`, `POST /v1/content/templates`, `PATCH /:id` | Versioned post copy; a post records the template version it started from |
| `GET`, `PUT /v1/branch-profiles/:branchId`, `POST /:branchId/sync` | The branch's public details, review link, Google location and special hours; sync (with `confirm: true`) publishes the description and special hours to Google |
| `GET /v1/reviews`, `GET /:id`, `GET /report` | Fetched Google reviews with filters (rating, reply state, escalated, dates), and the reputation report (volume, average, distribution, replies, median hours to reply, escalations) |
| `PUT /v1/reviews/:id/response`, `POST /response/submit`, `/response/decision` | Draft a public reply, submit it (blocked by a privacy check for phone numbers, emails and clinical wording, `422 PRIVACY_CHECK`), and a second person approves it for posting or sends it back |
| `POST /v1/reviews/:id/notes`, `GET`, `POST /v1/reviews/escalations`, `PATCH /:id` | Internal notes and escalations (owner, severity, due time, status), for `growth.leads` or `growth.manage`; never public |
| `POST /v1/reviews/sync/:branchId` | Fetches a linked branch's reviews now |

Workers (with `MESSAGING_WORKER`): approved posts are published at their time (each network recorded separately; a
timeout is *unknown* and never retried automatically); approved replies are posted to Google; each linked branch's
reviews are fetched every 30 minutes. Review requests are a workflow trigger (`review_request`): every completed visit
is asked the same way, with the branch's `{{review_link}}`; a branch without one is skipped (`NO_REVIEW_LINK`).

Not done yet: reading Facebook or Instagram comments and messages, changing the business name or address on Google
(Google re-verifies those), and Google Posts. Replies posted directly on Google appear here on the next fetch.

### Organisation, branches, departments and insurance (`/v1/organisation`, `/v1/configuration`, `/v1/departments`, `/v1/insurance`)

Departments are one master list. While an organisation has any, a staff member, therapist or billing service must name
an active one (`422 DEPARTMENT_UNKNOWN`); the name is stored as the master list spells it. A closed day refuses new
bookings and reschedules at that branch (`422 BRANCH_CLOSED`) and has no slots; weekly hours only warn: a therapist's
sessions outside them come back as `hoursWarnings`.

| Endpoint | Access | Does |
| --- | --- | --- |
| `GET /v1/organisation`, `PATCH` | member / `settings.organisation` | The profile with counts; PATCH takes `version` |
| `PUT /v1/organisation/contact`, `/operations`, `/specialties`, `POST /complete` | `settings.organisation` | Onboarding steps 2–4; specialties create missing departments; complete needs a phone, a classification and a specialty |
| `PUT /v1/organisation/logo`, `GET ?orgId=` | `settings.organisation` / member | Logo as the raw body (JPEG, PNG, WebP, at most 5 MB) |
| `GET /v1/configuration/branches`, `GET /:id` | `branches.view` | Branches (primary first) with today's appointments and staff; one branch with closures and capabilities |
| `POST /v1/configuration/branches`, `PATCH /:id` | `branches.create` / `settings.organisation` | Create (unique code, `409 BRANCH_CODE_TAKEN`; `roleIds` gives branch-limited roles access) or update with `version`; the primary branch stays active (`422 PRIMARY_BRANCH`) |
| `PUT /:id/hours`, `POST /:id/closures`, `DELETE /:id/closures/:closureId` | `branches.hours` | Weekly sessions (`422 HOURS_OVERLAP`); a closure for today or later, one per date (`409 CLOSURE_EXISTS`), returning how many appointments are already booked that day; only future closures can be removed |
| `GET /v1/departments`, `GET /:id` | member / `branches.view` | The list with counts (`?status=`); one department with its staff, therapists and services |
| `POST /v1/departments`, `PATCH /:id` | `settings.organisation` | Create (`409 DEPARTMENT_EXISTS`) or update with `version`; a rename carries the new name to every staff, therapist and service record |
| `POST /v1/departments/:id/members` | `settings.organisation` | `staffIds[]`, `practitionerIds[]`: moves them into the department (it must be active, `422 DEPARTMENT_INACTIVE`) |
| `GET /v1/billing/services` | any `accounting.*` or `settings.organisation` | The service catalogue with branch prices and history, without the rest of the ledger |
| `GET /v1/insurance`, `PUT /acceptance` | `settings.organisation` or `accounting.invoices` / `settings.organisation` | Whether the clinic accepts insurance, its partners and agreements |
| `GET /v1/insurance/overview` | `settings.organisation` | The dashboard's insurance section: partners, agreements, branches, totals (cover counts only active agreements in date) and members (patients with a policy, counted once; `active` = verified and in date today) |
| `PUT /v1/insurance/setup` | `settings.organisation` | The insurance step of registration, also used later: `{ accepts: false }`, or insurers, TPAs, draft agreements, branches, methods and coverage, saved together or not at all. Sending it again updates the drafts and never changes an active agreement. Turning insurance off with an active agreement is refused (`409 AGREEMENTS_ACTIVE`) |
| `POST /v1/insurance/partners`, `PATCH /:id` | `settings.organisation` | Add (or switch back on) a partner; a partner on an active agreement cannot be switched off (`409 PARTNER_IN_USE`) |
| `POST /v1/insurance/documents`, `GET /:id?orgId=` | `settings.organisation` | The agreement PDF as the raw body (checked by its bytes, at most 10 MB) |
| `POST /v1/insurance/agreements`, `PATCH /:id`, `POST /:id/activate`, `POST /:id/end` | `settings.organisation` | Draft an agreement (reference unique, `409 REFERENCE_TAKEN`), change it while a draft (`409 AGREEMENT_LOCKED`), activate it (`confirm: true`, not after its end date) or end it |

An agreement past its end date is returned as `expired` (derived, not stored). Ending one records who and when, cannot
be undone, and leaves existing claims as they are.

Changes to partners, agreements and policies publish an `insurance` live update to staff of the same organisation with
`settings.organisation` or `insurance.view`, so open dashboards reload. It carries no details and never reaches patients.

### Insurance policies and claims (`/v1/insurance/policies`, `/v1/insurance/claims`)

Claims are tracked by hand: staff submit on the insurer's or TPA's portal and record the result here. A claim reads its
invoice but never changes it, and a settlement does not record a billing payment. Every endpoint needs `insurance.view`
and, where shown, one more permission. Branch roles see claims of their branches; therapists only those of patients
booked with them. Without `insurance.policies`, `insurance.claims` or `insurance.process`, policy numbers come back
masked (`••••3456`).

| Endpoint | Also needs | Does |
| --- | --- | --- |
| `GET /v1/insurance/partners` | (or `settings.organisation`) | Active insurers and TPAs, for the policy form |
| `GET /policies?patientId=`, `GET /policies/:id/history` | | A patient's policies; what was changed, by whom |
| `GET /policies/register` | | Every policy of the clinic the person may see: `query`, `insurerId`, `tpaId`, `state` (`active`, `pending`, `expired`, `archived`), paging |
| `POST /policies`, `PATCH /:id`, `POST /:id/verification`, `POST /:id/archive` | `insurance.policies` | Add, edit, verify and archive (never delete). Editing a verified policy sets it back to pending, except its available cover |
| `POST /policies/:id/documents?kind=`, `DELETE /:id/documents/:documentId` | `insurance.policies` | `card_front`, `card_back` or `other`, as the raw body |
| `GET /policies/documents/:id?orgId=`, `GET /claims/documents/:id?orgId=` | | The file; `download=1` saves it |
| `GET /claims`, `/claims/summary`, `/claims/:id` | | `query`, `insurerId`, `tpaId`, `branchId`, `patientId`, `status` (or `under_review`), `from`, `to` (created), `sort`, `order`, paging |
| `GET /claims/report`, `GET /claims/export` | `reports.view` / `reports.export` | Counts and amounts by insurer, TPA and branch; at most 5000 rows |
| `GET /claims/invoices`, `/claims/options?invoiceId=`, `POST /claims`, `PATCH /:id`, `DELETE /:id` | `insurance.claims` | Choose an invoice, see what can be claimed and why not, and write, edit or discard a draft |
| `POST /claims/:id/status`, `PATCH /:id/references` | `insurance.process` | Submit, record a query, approval, rejection or settlement; change references and notes |
| `POST /claims/:id/documents?kind=`, `DELETE /:id/documents/:documentId` | `insurance.claims` or `insurance.process`; `clinical.write` may add treatment documents | Claim papers; removable only while a draft or under query |

Status moves draft → submitted → query → approved or rejected → settled (`409 INVALID_STATUS_CHANGE` otherwise). To
create or submit a claim:

- the policy is the patient's, unexpired today and covers the invoice date (`422 POLICY_NOT_USABLE`);
- the agreement is active, with the same insurer, and covers the branch and at least one service (`422 AGREEMENT_NOT_USABLE`);
- both allow the claim type (`422 METHOD_NOT_ALLOWED`);
- the amount is at most the covered lines and, for cashless, the unpaid balance (`422 AMOUNT_TOO_HIGH`);
- the invoice has no other open claim (`409 INVOICE_CLAIMED`).

Consultation and Therapy lines count as OPD, Diagnostic & Lab as diagnostics, Procedure as day care; consumables follow
the other covered lines. "Outstanding" counts cashless claims only, since reimbursements are paid to the patient.

Not done: splitting a bill between insurer and patient, insurer APIs, NHCX, pre-authorisation and matching insurer
payments to invoices.

### Search (`/v1/search`)

Open to every member; `q` is 2–100 characters (`400` otherwise). Returns up to 5 of each, newest first; a group
is `null` when the person may not read those records.

| Group | Permission | Matches on | Scope |
| --- | --- | --- | --- |
| `patients` | `patients.view` | Name, MRN, ABHA number, mobile | The member's care scope, as on the patient directory |
| `appointments` | `bookings.view` | Reference, patient name or MRN | Care scope and branches, as on the schedule |
| `invoices` | `accounting.invoices` | Reference, patient name or MRN | Organisation-wide, as on the billing pages |

### Health (no version prefix)

`GET /health/live` answers 200 while the process runs. `GET /health/ready` answers 200 only when Neon is reachable, otherwise 503.

---

## 8. Security

**Passwords**
- Hashed with Argon2id (19 MiB memory, 2 passes, 1 lane; OWASP baseline) with a random salt per password.
- Older, weaker hashes are upgraded at the next sign-in.
- The rule (8–128 characters, a letter and a number) is enforced on the server.
- An unknown email is checked against a dummy hash, so it takes as long as a wrong password.

**Sessions**
- Each sign-in gets a random 256-bit token. It lives in a cookie marked `HttpOnly` and `SameSite=Lax`, plus `Secure` in production (cookie name `__Host-clinicos_session`).
- The database stores only an HMAC of the token.
- A session ends after 30 minutes idle or 12 hours, and on sign-out, password reset or change, account disable, or "sign out everywhere".
- Each user is limited to 20 live sessions.

**Brute force**
- Login is limited per IP (30 per 15 minutes) and per email (10 per 15 minutes).
- 10 wrong passwords in a row lock the account for 15 minutes.
- Verification and reset codes: 6 digits, 10-minute expiry, 5 attempts, a 60-second resend cooldown, stored hashed, checked under a row lock.
- All counters live in Postgres, so the limits hold across every API instance.
- A coarse per-instance flood limit (300 requests per minute per IP) sits in front of everything.

**No account enumeration.** Register, resend and reset answer the same for every email. Login failures share one message.

**CSRF**
- `SameSite` cookies.
- A strict CORS allow-list with credentials.
- Every POST, PUT, PATCH and DELETE must come from an allowed `Origin`. A request carrying a cookie but no Origin is rejected.

**Authorisation**
- Global guards: every route needs a valid session and a verified email unless marked `@Public()` or `@AllowUnverified()`.
- Organisation routes check membership and permissions on every request, so changes apply immediately.
- Nobody can grant more access than they hold.
- System roles are read-only.
- An organisation must keep at least one active Super Admin, enforced under a row lock.
- Nobody can change their own access.

**SQL injection**
- All queries go through Prisma.
- The few raw queries (row locks, counters) use Prisma's tagged templates, which send values as bound parameters.
- A unit test fails if `$queryRawUnsafe`, `$executeRawUnsafe` or `Prisma.raw` ever appear.

**Input**
- Every body, parameter and header is validated with Zod.
- Bodies are limited to 100 kB.
- Emails are normalised to lower case, and the database enforces it with a CHECK constraint.

**HTTP**
- Helmet headers (HSTS, nosniff, frame options and others). No `X-Powered-By`.
- `Cache-Control: no-store`.
- A request id on every response.

**Logs and audit**
- Structured JSON logs with cookies, passwords, codes and tokens redacted.
- Internal errors return a generic message.
- The audit log records registrations, sign-ins and failures, lockouts, resets, password changes, session ends, role and membership changes, invitations and organisation creation.

**Secrets**
- Secrets live only in `backend.env` locally, or in a secret manager in production.
- The admin panel holds no secrets: its only setting is the public API URL.

---

## 9. Tests

```bash
npm test                  # unit tests, no database: config rules, Argon2, sessions, codes, CSRF check, HTTP stack, catalogue
npm run test:integration  # full flows against the Neon test branch (section 3.4); applies migrations first
npm run typecheck
```

The integration tests apply the real migrations to the test branch with `prisma migrate deploy`. Between tests they
truncate every table. Outgoing email is captured in memory.

Server logs are silent during tests. To see the error behind an unexpected 500, set `TEST_LOG_LEVEL=error` first
(PowerShell: `$env:TEST_LOG_LEVEL='error'`). Each database round trip takes as long as the distance to the Neon
region (about 250 ms from India to US East), so a full run there takes around half an hour.

---

## 10. Production

1. Create a separate Neon branch (or project) for production and keep its connection strings in your host's secret manager.
2. Set every variable from section 6. In production you also need:
   - `NODE_ENV=production`
   - `COOKIE_SECURE=true`
   - HTTPS `APP_URL` and `CORS_ORIGINS`
   - the `EMAILJS_` settings, or `SMTP_URL` and `MAIL_FROM`
   - `TRUST_PROXY` set for your proxies (`1` behind one load balancer; private ranges plus Cloudflare's on Render, see above)
3. Build and migrate, then start:
   ```bash
   npm ci
   npm run build
   npm run db:migrate:deploy   # needs DIRECT_URL
   npm start                   # node dist/main.js
   ```
4. Serve the admin panel and API on the same site, for example `app.example.com` and `api.example.com`, so the `SameSite=Lax`
   cookie is sent. If they must be on unrelated domains, set `COOKIE_SAMESITE=none`. Some browsers block such
   third-party cookies, though, so the same site is strongly preferred.
5. Point the load balancer health checks at `/health/live` (liveness) and `/health/ready` (readiness).

The API is stateless apart from the database, so it scales horizontally: run more instances behind the load balancer.
Neon's pooler absorbs the extra connections. Raise `DATABASE_POOL_MAX` per instance only if the pool waits.
