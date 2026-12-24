# ABDM specification notes (phase 0)

Checked 2026-12-18. These notes record what the official ABDM sources say today, and what that means for Clinic OS. Every point names its source. Points marked **UNVERIFIED** could not be confirmed from an official source and must be checked before the code that depends on them is written.

NHCX was out of scope until phase E. Its notes, checked 2026-12-20, are in section 13.

## Sources

| Source | What it is | Date seen |
|---|---|---|
| docs.abdm.gov.in/docs/hiecm/v3 | ABDM Developer Portal: milestone pages, API reference, authentication, troubleshooting | pages updated Sep–Oct 2026 |
| docs.abdm.gov.in/postman/hiecm-{gateway,m1,m2,m3}.postman_collection.json and hiecm-sandbox.postman_environment.json | Official Postman collections and sandbox environment, "generated from the ABDM HIE-CM specifications" | downloaded 2026-12-18 |
| docs.abdm.gov.in/skills/abdm-m1…m4.tar.gz | Official per-milestone reference bundles: every call, callback, error code and NHA test case, catalogue version 2026.09.16 | downloaded 2026-12-18 |
| nrces.in/ndhm/fhir/r4 | NRCeS FHIR Implementation Guide for ABDM | v6.5.0, generated 2025-05-08 |
| github.com/NHA-ABDM/ABDM-wrapper | NHA's reference wrapper (Java/Spring + MongoDB) | read 2026-12-18 |

Copies are in the session scratchpad. They are not committed because they are third-party material. The bundles say to download them again when they are older than the work, so re-download them at the start of each phase.

`sandbox.abdm.gov.in` now redirects to `sandbox.nha.gov.in`, which points HIE-CM developers to `sbxai.abdm.gov.in`. Older sandbox PDFs on `sandboxcms.abdm.gov.in` refuse automated download (HTTP 403).

## 1. Milestones, as ABDM defines them today

| Milestone | What it is | Applies to Clinic OS |
|---|---|---|
| M1 | ABHA creation, verification and login, one ABHA per patient record, Scan & Share at the counter | Yes |
| M2 | Clinic acts as **HIP**: care contexts, HIP-initiated and user-initiated linking, encrypted transfer of FHIR bundles under consent | Yes |
| M3 | Clinic acts as **HIU**: consent requests, consent notifications, fetching and decrypting records | Yes |
| M4 | Registries: HPR (professionals) and HFR (facilities), plus **linking a facility to our bridge** | The bridge-linking part is a prerequisite for M2/M3. Registering professionals and facilities is optional. |

**Prerequisites for M2** (milestone page M2):
- the facility is registered in **HFR** and has an HFR ID;
- that HIP ID is mapped to our client ID, either through the NHPR portal or through the M4 software-linkage API;
- a callback (bridge) URL is set for the client ID with the Update Bridge API.

This matches the "one integrator" decision: there is one client ID and one bridge URL, and each branch is a separate HIP/HIU ID (its HFR ID).

## 2. Hosts and environment

From the official sandbox environment file and the integrate references:

| | Sandbox | Production |
|---|---|---|
| Gateway (HIE-CM) | `https://dev.abdm.gov.in` | `https://apis.abdm.gov.in` |
| ABHA (M1) | `https://abhasbx.abdm.gov.in` | **UNVERIFIED** (third-party sources say `abha.abdm.gov.in`) |
| NHPR/HFR (M4) | `https://apihspsbx.abdm.gov.in/v4/int` | **UNVERIFIED** |
| `X-CM-ID` | `sbx` | `abdm` |

The hosts go into env and are never hard-coded.

## 3. Authentication

**Gateway session (all modules):**
- Call: `POST /api/hiecm/gateway/v3/sessions` with body `{clientId, clientSecret, grantType: "client_credentials"}` and headers `REQUEST-ID`, `TIMESTAMP`, `X-CM-ID`.
- The response gives `accessToken`, `expiresIn`, `refreshExpiresIn`, `refreshToken` and `tokenType`.
- Read the lifetime from `expiresIn`. Do not assume it.
- Every other call sends `Authorization: Bearer <accessToken>`.
- Error 401 / `900901` means the credentials are wrong for this environment. Back off; never loop.

**Headers on every call:**
- `REQUEST-ID`: a new UUID per call, logged before sending.
- `TIMESTAMP`: UTC ISO-8601 with milliseconds and a trailing `Z`.
- `X-CM-ID`.
- Plus `X-HIP-ID` or `X-HIU-ID` (the branch's HFR ID) where the call needs it, and `X-LINK-TOKEN` on HIP-initiated linking.

**M1 user token:**
- Enrolment or login returns a user token, which goes in `X-token: Bearer <token>`. Profile calls need both tokens.
- Login verify returns a short-lived token, and the verify-user call exchanges it for the real user token.
- `ABDM-1094` usually means the wrong kind of token was sent, not an expired one.

**M1 field encryption:**
- Aadhaar numbers, mobile numbers, OTPs and passwords are RSA-encrypted with the key from `GET /abha/api/v3/profile/public/certificate`. The response is `{publicKey, encryptionAlgorithm}`; the key is base64 DER with no PEM armour.
- Today the algorithm is `RSA/ECB/OAEPWithSHA-1AndMGF1Padding`. In Node, set the OAEP hash to `sha1` explicitly.
- Read `encryptionAlgorithm` and refuse to encrypt if it names an algorithm we don't support.
- Cache the certificate with an expiry.
- The M4 registries use a different certificate with `RSA/ECB/PKCS1Padding`. Never mix the two.
- Never log a value before it is encrypted.

**Inbound callbacks (to our bridge):**
- Every callback declares bearer authentication.
- ABDM **does not publish** keys for verifying that token's signature. The M2 reference says: "Do not invent a signature check against a key source the specifications do not publish." Confirm the verification method at onboarding.
- Until then, every callback must pass three checks before any work is done:
  1. A bearer token is present.
  2. A reply carries a `response.requestId` that we sent and have not handled yet.
  3. `X-HIP-ID` or `X-HIU-ID` names one of our own facilities.
- A callback that fails a check is logged and dropped: not stored, not answered, not retried.
- Shared sandbox bridges have received callbacks belonging to other organisations, so check 3 is a real tenant-isolation control.
- **UNVERIFIED:** the real token-verification method.

## 4. Callback mechanics

- ABDM calls `<bridge URL> + <callback path>`, for example `<bridge>/api/v3/hip/token/on-generate-token`.
- Answer `202 Accepted` right away and do the work afterwards. The reference warns that deliveries time out when work is done before the acknowledgement. This fits the existing outbox worker.
- A 202 on our outbound call only means ABDM received it. The outcome arrives later on a callback. The UI must never show a 202 as success.
- On the first delivery of each callback path, log the whole body and the header *names* (never their values) before parsing. Several payloads are not documented.
- Show inbound requests we have not answered as a visible state in the admin UI. "Nothing" is not an acceptable display.
- Error codes come bare or with a `: ` suffix (`ABDM-1001: `). Match on the code. Expect failures with an empty body.

## 5. M1: ABHA (endpoints from the official Postman collection)

**Mandatory NHA test groups for a private entity** (M1 bundle):

| Group | Cases |
|---|---|
| Create ABHA by Aadhaar OTP | CRT_ABHA_101, 102, 104–109, 112 (conditional), 113, 114, 116 |
| Log in with ABHA number | VRFY_ABHA_101, 201 |
| Log in with ABHA address | VRFY_ABHA_102, 202 |
| Find a forgotten ABHA by mobile | VRFY_ABHA_301–308 |
| Log in with Aadhaar OTP | VRFY_ABHA_401–405 |
| One ABHA per patient record | TAGGING_UNIQUEPATIENTID_UNIQUEABHANUMBER |
| Scan & Share at the counter | SHARE_PATIENT_PROFILE_701, 702 |

Optional groups: face, fingerprint and iris authentication, driving licence, update mobile, and read ABHA QR. Demo auth and benefit search apply only to government entities.

**Main calls** (host is the ABHA host):

| Purpose | Calls |
|---|---|
| Create ABHA | `POST /abha/api/v3/enrollment/request/otp` → `POST /abha/api/v3/enrollment/enrol/byAadhaar` |
| After creation | mobile/email verification through `request/otp` + `enrollment/auth/byAbdm`; `GET /enrollment/enrol/suggestion` then `POST /enrollment/enrol/abha-address` |
| Login / verify | `POST /abha/api/v3/profile/login/request/otp` → `/profile/login/verify` → `/profile/login/verify/user` (choose an account when there are several) |
| ABHA address login | `/abha/api/v3/phr/web/login/abha/{search,request/otp,verify}` and `/phr/web/login/profile/abha-profile` |
| Find ABHA | `POST /abha/api/v3/profile/account/abha/search` then the login OTP flow |
| Profile and card | `GET /abha/api/v3/profile/account`, `/account/qrCode`, `/account/abha-card` |

Rules from the reference:
- `enrol/byAadhaar` with `isNew: false` means the patient already has an ABHA. Continue with that existing account; never create a second one.
- A verify call returns an `accounts` **array**. One account means continue; several means show a chooser; none means offer creation.

**Scan & Share:**
- ABDM calls our bridge at `POST /api/v3/hip/patient/share`.
- We reply with `POST /api/hiecm/patient-share/v3/on-share`: acknowledgement status, `abhaAddress`, profile `{context (counter ID), tokenNumber, expiry}`, and `response.requestId`.
- The test cases require the patient to be **registered automatically without manual entry** (701).
- A returning patient is matched on name, mobile, gender, ABHA number and ABHA address. A match gets a token under the existing record; otherwise a new record is created (702).

**Implications for Clinic OS:**
- Only the encrypted Aadhaar value is sent to ABDM. We never store the Aadhaar number. `aadhaar_last4` stays as it is.
- One active ABHA per patient within an organisation is a mandatory test case. It needs a DB uniqueness constraint.
- Scan & Share needs a counter ID per branch desk, and creates a walk-in/queue token. Clinic OS already has a reception queue.

## 6. M2: HIP

**Calls we make** (gateway host):

| Call | Purpose |
|---|---|
| `POST /api/hiecm/v3/token/generate-token` | Link token. It arrives on `/api/v3/hip/token/on-generate-token` and is valid for **six months**: store it per patient, encrypted. |
| `POST /api/hiecm/hip/v3/link/carecontext` | HIP-initiated linking, with `X-LINK-TOKEN`. Body has `abhaNumber`, `abhaAddress`, `patient[] {referenceNumber, display, careContexts[], hiType, count}`. |
| `POST /api/hiecm/hip/v3/link/context/notify` | A linked care context changed. |
| `POST /api/hiecm/hip/v3/link/patient/links/sms/notify2` | SMS the patient about a linked record. |
| `POST /api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover` | Answer a discovery. Return only **unlinked** records. `matchedBy` is MR / MOBILE / ABHA_NUMBER / ABHA_ADDRESS. |
| `POST /api/hiecm/user-initiated-linking/v3/link/care-context/on-init` | Answer a link init (we issue an OTP reference). |
| `POST /api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm` | Answer a link confirm. |
| `POST /api/hiecm/consent/v3/request/hip/on-notify` | Acknowledge a consent notification. |
| `POST /api/hiecm/data-flow/v3/health-information/hip/on-request` | Acknowledge a health-information request. |
| `POST /api/hiecm/data-flow/v3/health-information/notify` | Report the transfer outcome (e.g. TRANSFERRED). |
| `POST <dataPushUrl from the request>` | Push the encrypted bundles. Listed in the reference as `/health-information/transfer`. |

**Callbacks we receive** (bridge):
- `/api/v3/hip/token/on-generate-token`
- `/api/v3/link/on_carecontext`
- `/api/v3/links/context/on-notify`
- `/api/v3/patients/sms/on-notify`
- `/api/v3/hip/patient/care-context/discover`
- `/api/v3/hip/link/care-context/init`
- `/api/v3/hip/link/care-context/confirm`
- `/api/v3/consent/request/hip/notify`
- `/api/v3/hip/health-information/request`
- `/api/v3/hip/patient/share` (Scan & Share)

**HI types (`hiType`):** DiagnosticReport, DischargeSummary, HealthDocumentRecord, ImmunizationRecord, OPConsultation, Prescription, WellnessRecord, Invoice.

**NHA test cases:** 13 (M2 test matrix). They are run with NHA's workbook before sandbox exit.

**Linking as built (C2, 2026-12-21).** These values are our reading of the documents and have not been confirmed against the sandbox:
- `abhaNumber` goes as a 14-digit number with no hyphens, as the Postman example shows. It is left out when the patient has no ABHA number on record.
- The patient `referenceNumber` is the clinic's MRN, and each care context `referenceNumber` is the visit reference. Consent artefacts will echo these back.
- `on-discover` carries `X-HIU-ID` set to our facility ID, as the Postman collection and NHA's scaffold show. That is odd for a HIP call, so check it in the sandbox.
- `sms/notify2` sends the 10-digit mobile in `phoneNo` with no `X-HIP-ID`. The example shows a masked number, so the expected format is unconfirmed.
- No-match on discovery is `ABDM-1010 "Patient not found"`, the code NHA's wrapper uses. Our own refusals on `on-init` and `on-confirm` use codes such as `OTP_INVALID`, `OTP_EXPIRED`, `HIP_OTP_UNAVAILABLE` and `ABDM-1056`, because ABDM publishes no codes for HIP-side refusals.
- The link token's lifetime is read from its JWT `exp` when present, and otherwise taken as 180 days.

**Consent and transfer as built (C3, 2026-12-22)**, also unconfirmed against the sandbox:
- The push to `dataPushUrl` carries no `Authorization` header: it goes to the requester, not ABDM, and a gateway token must not leave for a third-party address. If the sandbox requires one, revisit this.
- `checksum` is the MD5 hex of the FHIR document before encryption. NHA's wrapper sends the literal `"string"`.
- Our `keyMaterial` copies `dhPublicKey.expiry` and `parameters` from the request and sends our own X.509 public key and nonce, as the wrapper does.
- A refused `on-request` sends `hiRequest.sessionStatus: "ERRORED"` with an `error` object. The error shape for this call is not published.
- `on-notify` is acknowledged with `status: "OK"`. A consent that cannot be read, or that names another HIP, is acknowledged with `status: "UNKNOWN"` and an error.
- The consent signature is stored and not verified: no public key for it is published.

## 7. M3: HIU

**Calls we make:**
- `POST /api/hiecm/consent/v3/request/init`
- `POST /api/hiecm/consent/v3/request/status`
- `POST /api/hiecm/consent/v3/request/hiu/on-notify`
- `POST /api/hiecm/consent/v3/fetch`
- `POST /api/hiecm/data-flow/v3/health-information/request`
- `POST /api/hiecm/data-flow/v3/health-information/notify`
- `GET /api/hiecm/data-flow/v3/health-information/request/status/{transaction-id}`

**Callbacks we receive:**
- `/api/v3/hiu/consent/request/on-init`
- `/api/v3/hiu/consent/request/on-status`
- `/api/v3/hiu/consent/request/notify` (APPROVED / DENIED / REVOKED)
- `/api/v3/hiu/consent/on-fetch`
- `/api/v3/hiu/health-information/on-request`
- the data push to our `dataPushUrl`, which we choose.

**Consent request body:**
- `purpose.code` is one of CAREMGT, BTG, PUBHLTH, HPAYMT, DSRCH, PATRQT. Clinic OS uses CAREMGT.
- `patient.id` is the ABHA address.
- `hiu`, `requester`, `hiTypes[]`.
- `permission {accessMode, dateRange {from, to}, dataEraseAt, frequency}`.

Rules:
- **One consent request produces one artefact per HIP.** Store every artefact ID.
- Show what the patient *granted* (from `consentDetail`), which can differ from what was requested.
- When `dataEraseAt` passes, fetch answers `EXPIRED` and we must stop showing the records. This matches the decision to keep records until the erase date.
- The patient approves in the ABDM consent manager (the PHR/ABHA app). Our app never approves.

**NHA test cases:** 16 (M3 test matrix).

**Requests and receipt as built (D1–D2, 2026-12-20)**, unconfirmed against the sandbox:
- Callback shapes follow NHA's ABDM-wrapper (v3/hiu): on-init `consentRequest.id`; notify `notification{consentRequestId, status, consentArtefacts[{id}]}`; on-status `consentRequest{id, status, consentArtefacts}`; on-fetch `consent{status, consentDetail, signature}` (the wrapper reads the signature inside consentDetail, so both places are read); on-request `hiRequest{transactionId, sessionStatus}`.
- The acknowledgement to a notify is a list, `acknowledgement: [{status: 'OK', consentId}]`, as the wrapper sends it; the HIP-side one in C3 is a single object. Check which the sandbox expects for each.
- The requester identifier is `{type: 'REGNO', value: <council number>, system: 'https://www.mciindia.org'}`. The system value is not published; confirm it.
- The key we send expires after 24 hours; the wrapper sends the consent's erase date instead.
- The wrapper's HIU notify looks inverted (TRANSFERRED when the save failed); ours sends TRANSFERRED when at least one record was read, with OK/ERRORED per visit.
- The data push carries no credentials; ours is tied to the request by a one-off secret in the URL. If the sandbox sends an Authorization header, it is ignored.


## 8. Encrypting transfers (official data-flow page, via the M2 reference)

- ECDH on **Curve25519**, a fresh key pair and a 32-byte nonce per transfer.
- XOR the HIU nonce with the HIP nonce: the first 20 bytes are the HKDF salt, the last 12 bytes the IV.
- HKDF-SHA256 over the **x coordinate** of the shared point, with empty `info`, giving 32 bytes.
- AES-256-GCM with no additional authenticated data. Append the 16-byte tag, then base64-encode.
- Reference implementations: Fidelius (github.com/sukreet/fidelius) and the Fidelius CLI (Java, github.com/mgrmtech/fidelius-cli), which has Node examples that run the binary as a subprocess.
- **UNVERIFIED and highest technical risk:** how keys are encoded and which form of the curve is used. Third-party implementers report that ABDM's Curve25519 keys are X.509-encoded and use BouncyCastle's Weierstrass form, not standard X25519.
- **Plan:** implement in TypeScript (no Java on Render) and prove it byte for byte against the Fidelius CLI test vectors before any transfer code is written. If that cannot be achieved, the fallback is to run the CLI and ship a JRE, which needs your approval.

## 9. FHIR

- NRCeS ABDM IG **v6.5.0** (FHIR 4.0.1, package `ndhm.in#6.5.0`) is the current release. v7.0.0 exists only as a preview draft (2026-07-15). Build against 6.5.0.
- The package is at https://nrces.in/ndhm/fhir/r4/package.tgz, for the HL7 validator.
- Profiles Clinic OS can fill:

| Profile | Composition type | Content |
|---|---|---|
| OPConsultRecord | SNOMED `371530004` | Sections: chief complaints 422843007, physical exam 425044008, allergies 722446000, medical history 371529009, investigation advice 721963009, medications 721912009, follow-up 390906007, referral 306206005, other observations 404684003 |
| PrescriptionRecord | SNOMED `440545006` | One section with MedicationRequest entries |
| DiagnosticReportRecord | – | Order results |
| WellnessRecord | `type.text` "Wellness Record" | Sections are identified by title (Vital Signs, Body Measurement, …) |

- Not applicable: DischargeSummary and Immunization (no data), Invoice (out of scope).
- Validation options: the official HL7 validator needs Java, so it would run in CI/tests only. Lighter structural tests can run in Vitest. Decide in phase C.

## 10. Production and certification

- **UNVERIFIED** (only third-party sources were found):
  - sandbox exit needs the NHA functional test cases passed (official workbooks are in the bundles), a demo, an exit form, and a **WASA / Safe-to-Host security audit** by a CERT-In-empanelled auditor;
  - production credentials are issued after that;
  - each facility then needs its HFR ID mapped to the production client.
- Check the current process on sbxai.abdm.gov.in once you have a sandbox login.
- Until then, the product shows production as "not approved".

## 11. What changes in the plan

1. **Phase A:**
   - callback routes live under one bridge prefix (e.g. `https://<api>/abdm` + `/api/v3/...`), outside the `/v1` session/permission guards, protected by the three checks in §3;
   - answer 202 first, then hand the work to the outbox;
   - log the first delivery of each callback path whole (header names only, never values);
   - add a branch → HFR ID map and a "linked to our bridge" status.
2. **Phase B:** the mandatory M1 set is the priority:
   - Aadhaar-OTP creation;
   - ABHA number and ABHA address login;
   - find ABHA by mobile;
   - Aadhaar-OTP login;
   - one ABHA per patient;
   - Scan & Share with automatic registration.

   Biometric and face flows are optional and left out. They happen at the reception desk (admin panel and staff-app reception). The patient app offers linking and verification, not creation.
3. **Phase C:** Fidelius compatibility is the first task. Link tokens are stored encrypted for six months. Discovery returns unlinked visits only.
4. **Phase D:**
   - store every artefact per consent request;
   - display what the patient granted;
   - purge at `dataEraseAt` and on revocation.
5. **The NHA test workbooks** (M1, M2, M3) are the acceptance tests for each phase. They are run by a tester with sandbox identities; nothing is automated against real people.

## 12. Still needed from the user

- **ABDM sandbox:** a client ID and secret (sbxai.abdm.gov.in).
- **Callback URL:** a public HTTPS address for the bridge. The Render API URL works. Registering it uses our credentials, so it can be done once those exist.
- **HFR:** a test facility (sandbox), mapped to the client ID as HIP and HIU.
- **ABHA test accounts:** created in the sandbox (the sandbox PHR app), never real patients.

## 13. NHCX (checked 2026-12-20, before phase E)

The current source is the NHCX developer portal, https://docs.abdm.gov.in/docs/nhcx/v1 (pages last updated 24 September to 1 October 2026). The older HCX drafts (github.com/Swasth-Digital-Health-Foundation/hcx-specs, v0.7, 2022) are superseded. https://github.com/NHA-ABDM/nhcx holds only Postman collections and a provider guide, no code.

**Hosts** (getting-started/base-urls)
- Exchange: sandbox `https://apisbx.abdm.gov.in/hcx`, production `https://apisprod.nha.gov.in/hcx`; use-case paths start with `/v1`.
- Participant service: sandbox `https://apisbx.abdm.gov.in/pmjay/sbxhcx/participanthcxservice`, production `https://apisprod.nha.gov.in/pmjay/hcx/participanthcxservice`.

**Authentication** (reference/authentication, getting-started/quickstart)
- The ABDM gateway session (`/api/hiecm/gateway/v3/sessions`, same client ID and secret as ABDM, `X-CM-ID` on that call only); lifetime 1200 s.
- Every NHCX call sends the token as `bearer_auth: Bearer <token>`, not `Authorization`.

**Envelope** (getting-started/jwe-message-format, reference/envelope-fields)
- Body `{"payload": "<compact JWE>"}`; `alg` RSA-OAEP-256, `enc` A256GCM, encrypted for the recipient's certificate.
- Mandatory protected-header fields: `x-hcx-sender_code`, `x-hcx-recipient_code`, `x-hcx-api_call_id` (new UUID per message), `x-hcx-correlation_id` (a request's own api_call_id; a response repeats the request's), `x-hcx-timestamp`, `x-hcx-status`. Optional: `x-hcx-request_id` (sent anyway), `x-hcx-workflow_id`, `x-hcx-ben-abha-id`, `x-hcx-use_case`, `x-hcx-debug_flag`, `x-hcx-debug_details`. `x-hcx-error_details` `{code, message, trace}` on an error response.
- `x-hcx-status`: request.initiated, request.queued, request.dispatched, request.stopped, response.partial, response.complete, response.error.
- Timestamp: **UNVERIFIED**, sources disagree (ISO 8601 with +05:30 in the JWE page sample; UTC Z in the FAQ; epoch in a workbook). Built with ISO 8601 +05:30, the format of the reference sample; to confirm in the sandbox.
- A reused correlation id is refused (NHCX-1006).
- Receipt: the exchange answers 202 with `{timestamp, api_call_id, correlation_id, result{sender_code, recipient_code, entity_type, protocol_status}, error{code, message}}`. Our callback must answer within 30 seconds; the exchange retries five times, then marks the message request.stopped.

**Callbacks:** NHCX calls the participant's registered `endpoint_url` followed by the path, e.g. `<endpoint_url>/v1/preauth/on_submit`. Every participant must also host `/v1/error`.

**Use cases** (reference/fhir/*)
- Eligibility: provider `/v1/coverageeligibility/check`, answer on `/v1/coverageeligibility/on_check`. In force: `CoverageEligibilityResponse.insurance[0].inforce`; balance `insurance[].item[].benefit[].allowedMoney`.
- Pre-auth: `/v1/preauth/submit` → `/v1/preauth/on_submit`; `Claim.use = preauthorization`. Approved amount `ClaimResponse.total[category=benefit]`; payer case number in `preAuthRef`. Outcome per workflow: 20 queued, 21 approved, 22 enhancement approved, 23 rejected, 24 and 241 queried. **UNVERIFIED:** whether a rejection comes as outcome `error` or `complete`; the status is read from the workflow code and the adjudication, never from the outcome alone.
- Claim: `/v1/claim/submit` → `/v1/claim/on_submit`; `Claim.use = claim`; workflow 15. Outcome per workflow: 25 queued, 26 approved, 27 queried, 291 rejected. ClaimResponse carries no payment.
- Communication: started by the payer on `/v1/communication/request` (CommunicationRequest with the query text); the provider answers on `/v1/communication/on_request` with a Communication carrying text and PDF attachments.
- Payment: the payer sends `/v1/paymentnotice/request` (workflows 30 initiated, 31 processed, 33 settled): PaymentNotice.amount, PaymentReconciliation.paymentAmount, paymentDate and `paymentIdentifier` (type UTR). The provider acknowledges on `/v1/paymentnotice/on_request`; the acknowledgement confirms receipt, not agreement. Per the user's decision (2026-12-20) Clinic OS records it on the claim and never posts a billing payment.
- Status: `/v1/status` with an empty payload; the protected header's correlation id is the api_call_id being checked; answer on `/v1/on_status`.

**FHIR:** ABDM FHIR IG 6.5.0 (https://nrces.in/ndhm/fhir/r4/, R4 4.0.1). NHCX bundles are type `collection`: ClaimBundle, ClaimResponseBundle, CoverageEligibilityRequestBundle, CoverageEligibilityResponseBundle, TaskBundle. Claim type SNOMED 737481003. **UNVERIFIED:** the identifier systems for the provider and payer Organizations (examples use `https://facility.abdm.gov.in`, `https://nhcx.abdm.gov.in` and `https://irdai.gov.in` on different pages); the built bundles use the HFR system for the provider and the NHCX participant code for the payer, to check with NHCX's FHIR validation.

**Certificate** (getting-started/your-certificate): 2048-bit RSA key and a self-signed X.509 certificate valid 365 days; registered as base64 of the PEM in `encryption_cert`. Another participant's certificate: `POST <participant service>/fetch/certs` with `{"participantid"}`, or `participant/search` with `{"participant_code"}` (status, endpoint_url, encryption_cert). The purpose of `signing_cert` is **UNVERIFIED**; the sandbox example leaves it empty.

**Onboarding** (getting-started/get-your-sandbox-credentials, creating-and-updating-a-participant): the facility's HFR ID; ABDM sandbox credentials (Milestone 1 supported); participant create with the ABDM client ID as registry id, provider role 10001, the encryption certificate and the endpoint URL; NHCX issues a participant code (examples look like `1000004446@hcx`; the format rule is not stated). Sandbox test payer: `1000003538@hcx`. Production needs a certification review and a passcode sent to the HFR-registered mobile.

**Still needed from the user for NHCX:** NHCX sandbox participant creation for each branch (after the ABDM sandbox credentials and HFR ID exist), and each insurer's or TPA's NHCX participant code.
