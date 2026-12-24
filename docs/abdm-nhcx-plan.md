# ABDM and NHCX integration plan

Status: phase 0 done 2026-12-18 (see `docs/abdm-nhcx-spec-notes.md`, section 11 for what it changed); nothing built yet. Date: 2026-12-18. The brief is in `ABDM_NHCX_INTEGRATION_PROMPT.md`.

## 1. Where we start

| Area | Today | Gap |
|---|---|---|
| ABHA | `patients.abha_number` (typed in, never verified); `aadhaar_last4` | No verification, linking history, uniqueness or masking |
| Facility identity | Branches with addresses; no HFR ID | Every branch that joins ABDM needs an HFR ID |
| Practitioner identity | Council registration number in staff records; no HPR ID | HPR ID only if M4 applies to us |
| Records to share | Encounters, vitals, diagnoses, allergies, prescriptions, orders and results, care plans, referrals | No FHIR mapping, no care contexts |
| Records from others | None | Consent requests, fetch, storage with provenance |
| Insurance | Partners, agreements, policies, manual claims with documents and history, dashboard overview | No electronic exchange; settlement does not post a payment |
| Platform pieces | Encrypted per-org secrets, outbox worker with retries, raw-body webhooks, SSE, audit log, permission catalogues | Reused as they are; no new infrastructure |

## 2. Start now: external steps (only the clinic owner can do these)

These take days or weeks, so they should run alongside the build.

1. **ABDM sandbox account** at sandbox.abdm.gov.in. You get a sandbox client ID and secret.
2. **HFR registration** for each branch that will join ABDM (facility manager login, then approval by the state).
3. **Decide the public callback URL.** ABDM calls our API, so it must be the Render API address over HTTPS. Register it as the bridge URL in the sandbox.
4. **NHCX sandbox onboarding** as a provider participant. It needs the HFR ID, and NHCX issues a participant code. Generate the encryption key pair on our side.
5. Later: the production steps (functional testing / certification with ABDM, a security audit as required, and the NHCX production go-live). We cannot start these until the sandbox flows pass.

Until steps 1–3 are done, the code can be built and unit-tested, but nothing can be marked as connected.

## 3. Build phases

Every phase:
- runs on the feature branch;
- applies its migrations to the Neon **test** branch first, and to main only with your approval;
- ends with tests and a status note.

| Phase | Builds | Depends on | Size |
|---|---|---|---|
| 0. Spec check (**done**) | `docs/abdm-nhcx-spec-notes.md`: current milestone definitions, API versions, auth, encryption, FHIR profiles, NHCX protocol, each with its source | – | small |
| A. Foundation (**built, not sandbox-run**) | Backend `modules/abdm` (gateway client, token cache, callback controller, transaction log, retries through the outbox worker); per-branch ABDM settings; admin page Configuration › ABDM & NHCX; `abdm.manage` permission | 0 | medium |
| B. ABHA / M1 (**built in backend, admin panel, staff app and patient app; not sandbox-run**) | ABHA verify, create, link/unlink with history; Scan & Share at the desk; duplicate rules; migrate `abha_number`; ABHA section in the admin patient profile, the reception workspace and the patient app (verify and link only; English, Hindi and Telugu, the languages the app offers today) | A + sandbox credentials | large |
| C. M2 / HIP (**C1–C4 built: encryption, FHIR builders, care contexts, linking, consent and transfer with a disclosure log, admin screens; PDF variants not built; not sandbox-run**) | Care contexts (one per signed visit); linking and discovery; FHIR mappers (OP consult, prescription, diagnostic report, wellness); encrypted transfer and notification; disclosure audit | B | large |
| D. M3 / HIU (**D1–D3 built: consent requests, fetch, encrypted receipt, erase on date or revoke, chart screens; patient app to follow; not sandbox-run**) | Consent requests from the doctor workspace and admin; consent status callbacks; fetch, decrypt, validate, store with provenance and erase date; read-only "from other facilities" in charts; consent list in the patient app | C (same crypto and FHIR code) | large |
| E. NHCX | Participant settings in the registration step and on the insurance configure page; partner participant codes; eligibility, pre-auth, claim, communication and payment notice on existing claims; status changes only when the insurer confirms them; dashboard split between exchange-confirmed and manual figures | A + NHCX sandbox onboarding | large |
| F. M4 / HPR | Assessment report; HPR ID verification on staff records only if an official API is available to us | 0 | small |

Phase A status (2026-12-18):
- Backend `modules/abdm`: gateway client with session cache; bridge at `PUBLIC_API_URL/abdm/api/v3/...`; transaction and callback log with encrypted bodies cleared after `ABDM_RETENTION_DAYS`; worker with retries.
- `/v1/abdm` endpoints: status, live connection check, per-branch HFR facility, exchange log, retry.
- Permission `abdm.manage`, migration `20261218090000_abdm_foundation`, and the admin page Configuration › ABDM & NHCX.
- Tested against a fake gateway only. The migration is applied on the Neon test branch, not on main.
- Before phase B: sandbox credentials, the bridge URL registered with ABDM, and one branch's HFR ID linked to Clinic OS in the sandbox. Then a live check from the admin page.

Phase C1 status (2026-12-20):
- `abdm/fidelius.ts`: Fidelius ECDH (BouncyCastle's Weierstrass Curve25519) + HKDF-SHA256 + AES-256-GCM in TypeScript, no Java. It matches the Fidelius CLI reference vector byte for byte. Generated keys run in Node's constant-time X25519, and public keys are sent in X.509 form, as NHA's reference wrapper does.
- `abdm/fhir.ts`: OPConsultRecord, PrescriptionRecord, DiagnosticReportRecord and WellnessRecord document bundles, to the NRCeS 6.5.0 profiles and codes. They are not yet checked with the HL7 validator, which needs Java and belongs in the sandbox step. Medicines and orders are text-coded, because the product holds no SNOMED drug or LOINC order codes. Clinicians carry the clinic's own identifier, as there are no HPR IDs yet.
- `abdm/care-contexts.service.ts`: one care context per signed consultation at a HIP-enabled branch, holding only what the patient app releases. Prescriptions and orders made outside a consultation are not shared yet.
- No new table yet: care-context links and link tokens come with C2.

Phase C2 status (2026-12-21), linking. Built and tested against a fake gateway; not sandbox-run. Migration `20261221090000_abdm_linking` (not yet applied to any Neon branch):
- Clinic-started linking (`abdm/hip-linking.service.ts`). A sweep every 30 seconds links each signed visit at a HIP branch to the patient's verified ABHA address. It asks for a link token once per facility and address, keeps it encrypted, and reuses it for six months, or until the JWT expiry when the token carries one. A refused token is kept with ABDM's reason and is not asked for again on its own, because a repeat is answered ABDM-1092. A person retries after five minutes (`POST /v1/abdm/patients/:id/links/retry`). ABDM-1026 (invalid token) fetches a fresh one and links again. Records added to a linked visit later, such as a result reviewed after signing, are announced with `link/context/notify`.
- Patients without an ABHA: when a visit is signed, ABDM is asked to text them a link to find the clinic (`sms/notify2`). This happens once per visit, only within a day of signing, and only for patients who accept SMS.
- Patient-started linking (`abdm/user-linking.service.ts`). A discovery is matched on the verified mobile (or the clinic's record number), then name, gender and year of birth within five years. Two or more matches count as no match, and so does a matched patient with nothing left to link. Both are answered ABDM-1010, so a discovery never reveals who is a patient. The chosen visits get a six-digit code by SMS through the clinic's MSG91 channel and the branch's DLT template (`abdm_facilities.link_otp_template_ref`: var1 is the code, var2 the branch name). The code never enters the inbox, the outbox, a log or the database: only an HMAC of it is kept. A code lasts 10 minutes and allows 3 wrong tries and 3 sends per request.
- Values to confirm in the sandbox are listed in the spec notes. The screens came in C4.

Phase C3 status (2026-12-22): consent and transfer. Built and tested against a fake gateway and a fake requester that decrypts what is pushed. Not sandbox-run. Migration `20261222090000_abdm_consent_transfer` is not applied to any Neon branch yet.
- `abdm/hip-transfer.service.ts`, consent: each consent ABDM sends is stored whole (encrypted) with its record types, visits, dates, purpose, requester and expiry, and acknowledged. Revocation, expiry and denial end it.
- Data requests: each request is checked against the stored consent before it is acknowledged. Unknown → ABDM-1112. Expired → ABDM-1061. Not granted → ABDM-1062. Also refused: dates outside the consent, an expired key, and a push address that is not public HTTPS (no localhost, private or cloud-metadata addresses, no redirects).
- Transfer: a worker builds one FHIR document per consented visit and record type. A visit qualifies only if it is linked to the consent's ABHA address at this facility and falls in the requested dates. Each document is encrypted with Fidelius for the requester's key and pushed in pages of 7, with no ABDM credentials sent to the requester. A failed push is retried twice, after 1 and 4 minutes. ABDM is then told TRANSFERRED/DELIVERED or FAILED/ERRORED. The consent is checked again just before the push.
- Disclosure log: `abdm_disclosures` holds one row per visit and record type sent, with the requester and purpose. `GET /v1/abdm/patients/:id/sharing` shows consents and disclosures.
- Known limits:
  - ABDM publishes no key to verify its callback tokens, so a forged consent plus a forged data request is guarded only by the facility and request-id checks and by the need to know a linked ABHA address and visit references. Ask NHA at onboarding how to verify callbacks or the consent signature, which is stored but not checked.
  - PDF versions of each record type, which NHA's test set asks for, are not built.

Phase C4 status (2026-12-20): screens in the admin panel. Tested in the admin test suite against fakes.
- ABDM & NHCX page, facility form: a branch that shares records (HIP) takes the MSG91 DLT template for linking codes (var1 the code, var2 the branch name). The facilities table says when a HIP branch has none, because patient-started linking is then off.
- Patient overview, "Record sharing (ABDM)" card, shown only with `abdm.manage`. It lists the visits linked to the patient's ABHA (who linked them, the record types, ABDM's reason when linking failed) and each link ABDM refused, with a "Try linking again" button that respects the five-minute wait. It also lists the consents (requester, purpose, record types, date range, expiry or end) and, folded, every record type disclosed, marking any the requester did not receive. Record contents are never shown in the card.
- Not in C4: the patient-app view of who saw their records. It belongs with the patient-app consent list in phase D.

Phase D split (2026-12-20): D1 consent requests and their callbacks; D2 fetching the consent, requesting and receiving the data, erasing it; D3 screens (request form and "From other facilities" in the patient record); D4 the patient app's view of consents and of who saw their records.

Phase D1–D2 status (2026-12-20): built and tested against a fake gateway, with the test acting as the other facility and encrypting records for our key. Not sandbox-run. Migration `20261223090000_abdm_hiu` (abdm_consent_requests, abdm_consent_artefacts, abdm_received_records) is applied only to the local test database.
- Requests (`abdm/hiu.service.ts`): `POST /v1/abdm/patients/:id/record-requests` with the branch, record types, date range and how many days to keep the records (1–365). Needs the new permission `clinical.abdm_records` (added to the Clinician template; existing roles must be given it), a branch with HIU on, the patient's verified ABHA address, and the requesting doctor's medical council registration number from their staff profile, which ABDM requires. Purpose is always care management. One open request per patient and branch.
- ABDM's answers: on-init stores ABDM's request id; notify and on-status (`POST /v1/abdm/record-requests/:id/status-check`) record granted, denied, revoked or expired. Each granted consent artefact is acknowledged and fetched; what the patient actually granted (facility, types, visits, dates, erase date) is stored, and the data is requested at once.
- Receiving: each data request uses a fresh Fidelius key pair and a push address `<bridge>/hiu/data-push/<one-off secret>`; only the secret's hash is kept, and the request log masks it. That route accepts bodies up to 20 MB. Pages are checked, decrypted, checked against the MD5 checksum where one is given, kept only for visits the consent names, and sealed again with Clinic OS's key. A page pushed twice is stored once. When every page is in, ABDM is notified per visit (OK or ERRORED), and the key and secret are deleted. Requests with nothing after an hour are given up, keeping any pages that arrived. `POST /v1/abdm/consent-artefacts/:id/refetch` asks again.
- Erasing: a revoked or expired consent deletes its records at once; a 30-second sweep deletes records whose erase date has passed.
- Reading: `GET /v1/abdm/patients/:id/records` lists requests, grants and records without contents; `GET /v1/abdm/received-records/:id` opens one document and is audited (`abdm.record.viewed`). Both follow the chart's care scope.
- Known limits: entries sent as a link instead of content are refused; the consent signature is stored, not verified; requests use only the care-management purpose.

Phase D3 status (2026-12-20): screens in the admin panel, tested against fakes.
- Patient record, Records tab: a "From other facilities (ABDM)" card for staff with `clinical.abdm_records`. "Request records" opens a form: requesting branch (the patient's home branch first), record types, date range, and how long to keep the records (7 days to 1 year). The server's refusals (no registration number, no ABHA, branch not an HIU, a request already open) are shown as sent.
- The card lists each request with its status, the facilities that granted it (types, records received, kept until), "Ask ABDM for an update" while waiting, and "Ask again" when a transfer failed or was partial. Received records are listed by date and open read-only in a drawer. Each opening is audited by the server.
- The record view (`features/abha/fhirView.js`) turns each Composition section into plain lines (conditions, medicines with dosage, observations with values, reports with conclusions). Narrative HTML from other facilities is reduced to text and never rendered; attachments are named but not shown. Entries the Composition does not list appear under "Other entries".
- Not in D3: the staff mobile app. Requests are made from the admin panel's patient record.

Phase D4 status (2026-12-20): built; backend tested, patient-app screen typechecked but not yet opened on a phone.
- `GET /v1/patient/abha/sharing` returns, for each clinic record the account is linked to: the ABDM consents the clinic answered as HIP (facility and doctor who asked, purpose, record types, date range, approved, ended or open-until) with each record type sent and the visit it came from; and the requests the clinic made as HIU (doctor, branch, types, dates, status, each facility that granted with the number of records received and when they are deleted). It never returns record contents, consent bodies, consent ids or the doctor's registration number, and only the account's own records. Tested in `test/integration/abha.test.ts`.
- Patient app: a "Record sharing" screen (`src/app/abha-sharing.tsx`), opened from the ABHA screen with "Who has seen my records" once an ABHA is linked. It is view-only: approving, denying and revoking happen in the patient's ABHA app, and the screen says so. English, Hindi and Telugu strings; the other four languages show English for now.

Phase E split (2026-12-20): E1 the exchange itself (participant key and certificate per branch, insurer and TPA participant codes, the encrypted envelope, sending through a queue, receiving callbacks with a receipt, status checks); E2 eligibility, pre-auth and claim on existing claims, with status changes only on the insurer's answer; E3 insurer queries (answered with documents) and payment notices (recorded on the claim, no billing payment); E4 admin screens and the dashboard split. Spec notes: section 13.

Phase E1 status (2026-12-20): built and tested against a fake exchange and registry, with the test acting as the payer. Not sandbox-run. Migration `20261224090000_nhcx_exchange` (nhcx_participants, nhcx_messages, insurance_partners.nhcx_code) is applied only to the local test database.
- Module `modules/nhcx`. NHCX uses the ABDM client and session (same env credentials); `bearer_auth: Bearer <token>` on every call. New optional env `NHCX_EXCHANGE_URL` and `NHCX_REGISTRY_URL`; sandbox hosts are defaulted, production must be set.
- Per branch (needs its HFR ID): `POST /v1/nhcx/branches/:id/key` makes a 2048-bit RSA key and a self-signed certificate valid a year (the private key is kept encrypted and never returned); `GET .../certificate` downloads the PEM; the response also gives the base64 form NHCX registers as `encryption_cert`, and the endpoint URL to register (`<PUBLIC_API_URL>/nhcx`). `PUT .../code` saves the participant code NHCX issues; `POST .../check` asks the registry for its status, endpoint and whether its certificate is ours. Replacing a key needs `replace: true`.
- Insurers and TPAs: `PUT /v1/nhcx/partners/:id/code` (one code per clinic).
- Messages: queued with a fixed protocol header (api_call_id, correlation id, IST timestamp, workflow id, ABHA number grouped), encrypted at send time for the recipient's registered certificate (RSA-OAEP-256 + A256GCM, checked against the `jose` library), retried on network or 5xx failures, failed on a refusal (including a 202 receipt that reports an error). Incoming messages to `<PUBLIC_API_URL>/nhcx/v1/<action>` are decrypted with the addressed branch's key, answered with a receipt at once, kept encrypted, and acted on by the worker. An answer must belong to a thread we started with that payer, or it is refused. `/v1/error` and `/v1/on_status` are recorded on the message they concern. Status checks: `POST /v1/nhcx/messages/:id/status-check`; log `GET /v1/nhcx/messages`; retry `POST /v1/nhcx/messages/:id/retry`.
- Settings: keys and codes need `settings.organisation`; the registry check and log need `abdm.manage`.
- Known limits: how NHCX authenticates its calls to us is not documented, so a message is trusted only as far as its encryption for our key and its link to a thread we started; the timestamp format and the purpose of `signing_cert` are to be confirmed in the sandbox; participant creation with NHCX is done by hand on their portal.

Phase E2 status (2026-12-20): built and tested against the fake exchange, with the test acting as the payer. Not sandbox-run. Migration `20261225090000_nhcx_claims` (NHCX step columns on policies and claims; status history may have no staff member) is applied only to the local test database.
- Eligibility: `POST /v1/nhcx/policies/:id/eligibility` (optional `branchId`, default the patient's home branch) sends a CoverageEligibilityRequest bundle; the answer records in force, the balance left (sum of allowedMoney) and any note on the policy. It never verifies the policy: staff still do. `GET /v1/nhcx/policies/:id`.
- Pre-auth: `POST /v1/nhcx/claims/:id/preauth` for a draft cashless claim (Claim.use preauthorization, workflow 12). The answer records acknowledged, approved (amount and the insurer's pre-auth reference), queried or rejected on the claim, which stays a draft.
- Claim: `POST /v1/nhcx/claims/:id/submit` for a draft cashless claim, after the same checks as a manual submission (Claim.use claim, workflow 15, the approved pre-auth reference, invoice lines as items with element ids, the claim's documents attached up to 10 MB). The claim stays a draft marked "sent" until the insurer answers: acknowledged → submitted (the insurer's reference, or the NHCX thread id), approved (amount, decided today), queried (the insurer's note) or rejected (its reason). Status history and audit entries name no person ("Insurer (NHCX)").
- The decision is read from the workflow id first (pre-auth 20/21/22/23/24/241, claim 25/26/27/291); without one, only an outcome and amount that agree move the claim. An unclear answer, an approval above the requested amount, or an answer out of order is kept as a failed message for staff and moves nothing. A late acknowledgement is ignored.
- While a pre-auth or claim is with the insurer, the claim cannot be edited or discarded; once sent through NHCX, its status cannot be changed by hand except to record the settlement. A refused message marks the step failed, and the claim can be sent again (as a new thread); the message log's retry is refused for claim messages.
- Payers: claims go to the TPA when it has an NHCX code, otherwise to the insurer. Reimbursement claims are not sent (the patient claims those).
- Bundle choices to confirm with NHCX's FHIR validation: provider identifier system (HFR), payer identifier (participant code), claim type (HL7 "professional"), and the practitioner identifier (medical council number, where NHCX asks for an HPR id).
- `GET /v1/nhcx/claims/:id` gives the NHCX state and the claim's messages. Screens come in E4; until then the claim page still offers manual status buttons that the API refuses for NHCX claims.

Phase E3 status (2026-12-20): built and tested against the fake exchange, with the test acting as the payer. Not sandbox-run. An insurer's question (`communication/request`) is matched to the claim by the clinic's reference, the insurer's reference or the pre-auth reference, and only among claims sent to that same payer; a submitted claim moves to query. Staff answer with text and the claim's own documents (`POST /v1/nhcx/questions/:id/reply`, at most 10 MB); a refused answer can be sent again. A payment notice (`paymentnotice/request`) is always acknowledged; at the settled stage (workflow 33) on an approved claim it records the settlement (amount, date, UTR, deductions in the remarks) and never posts a billing payment. Notices for unapproved claims, overpayments or unknown claims are kept for staff. Migration `20261226090000_nhcx_queries_payments` is applied only to the local test database.

Phase E4 status (2026-12-20): admin screens built. The ABDM & NHCX page has the NHCX connection, each branch's key (made, replaced), certificate download, participant code and registry check, insurers' and TPAs' codes, and the message log (resend only for messages not tied to a claim or policy; status check for accepted or unknown ones). The claim page has an NHCX panel (pre-auth and claim steps with send buttons, insurers' questions answered with the claim's documents, payment notices, messages); edit and discard are hidden while the insurer has the claim, and the backend's `nextStatuses` offers only Settle for an NHCX claim. Policies show the last eligibility answer with a Check eligibility button. The owner dashboard has no claim figures, so the split between exchange-confirmed and hand-recorded counts is on the Claims page tiles (`GET /v1/insurance/claims/summary` returns `nhcx` totals). Tested with fakes only; not sandbox-run.

Suggested order: 0 → A → B → C → D, with E started once NHCX onboarding is approved. E needs only A, so it can run in parallel with C and D.

## 4. Data model (first draft; final shape after phase 0)

New tables. All are scoped to an organisation, and to a branch where it applies:

- `abdm_facility_settings`: branch → HFR ID, environment, HIP/HIU flags, status, last health check.
- `patient_abha_links`: patient, ABHA number (encrypted, plus a hashed lookup for uniqueness), ABHA address, verified-by method, status, linked/unlinked by and when. Unique: one active link per organisation and ABHA.
- `abdm_transactions`: request ID (unique), correlation ID, type, direction, status, attempt count, next retry, error code. Bodies are not stored, only what is needed to resume.
- `abdm_care_contexts`: encounter → care context reference, linked-to ABHA, link status.
- `abdm_consents`: role (HIP or HIU), consent request ID, artefact ID, purpose, HI types, date range, expiry, erase-by date, status, history rows.
- `abdm_disclosures` (as HIP) and `abdm_received_records` (as HIU: source facility, care context, FHIR bundle encrypted at rest, received at, erase by).
- `nhcx_participants` (per organisation or branch, secrets encrypted with the channel-secrets pattern) and `insurance_claim_exchanges` (one row per HCX message on an existing `insurance_claims` row, with its correlation and API call IDs).

`insurance_partners` gets `nhcx_participant_code`. Existing claims, policies and the dashboard stay as they are, with new fields added.

## 5. Decisions

Answered 2026-12-18: (1) one integrator; (2) share the same records the patient app releases; (3) keep imported records encrypted until the erase date; (5) this round builds phases 0 and A–D, and NHCX (E) follows once NHCX onboarding is approved. Decision 4 answered 2026-12-20: record only. A settlement notice is stored on the claim (amount, UTR, date) and marks it settled; billing staff post the payment themselves. Phase E is built against a fake exchange before NHCX sandbox onboarding, and stays marked not sandbox-run until a participant code is issued.

Original questions:

1. **Ownership:** Clinic OS as one integrator (one ABDM client, each branch its own HFR facility), or each clinic with its own ABDM client? Recommended: one integrator.
2. **What is shared as HIP:** only what the patient app already releases (signed visits, reviewed results), or everything signed? Recommended: the same release rules.
3. **Imported records:** keep them encrypted until the consent's erase date, or show them only during the session without storing them? Recommended: keep them until the erase date.
4. **NHCX settlement:** should a settled claim post a billing payment against the invoice? Today it does not.
5. **Scope of this round:** all phases, or stop after M1–M3 and do NHCX once onboarding is approved?

## 6. What "done" will mean

A phase is done only when its flows have run against the **ABDM or NHCX sandbox** with sandbox test identities, and the tests pass. Production use additionally needs ABDM certification and NHCX go-live approval. The product will show those as pending until you confirm they are granted.
