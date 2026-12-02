# Clinic OS: Staff App

One mobile app for clinic staff, built with Expo (SDK 58), Expo Router and NativeWind. It talks to the
ClinicOS API in `../backend`. After signing in, a person sees the workspace their role's permissions open:
doctor, reception or nurse.

## Access control

The server decides everything. The app only picks which screens to show first:

| Workspace | Opens when the person has |
| --- | --- |
| Doctor | `clinical.write` and an active practitioner profile |
| Reception | `bookings.view` and `bookings.create` |
| Nurse | `clinical.vitals` |

Someone who qualifies for more than one can switch from their profile. Someone who qualifies for none is told
to use the admin panel. Reception screens never receive clinical detail.

## Run it

Needs Node 22.13 or newer, and the API running (see `../backend/README.md`). Phone sign-in uses Firebase's native
libraries, so the app **does not run in Expo Go**. It needs its own development build.

**Before the first build:** finish the Firebase console steps in `../backend/README.md` ("Phone sign-in") and put this
app's `google-services.json` and `GoogleService-Info.plist` in this folder. They identify the Firebase project and are
not secrets; commit them so cloud builds receive them (or give EAS the paths as file variables named
`GOOGLE_SERVICES_JSON` and `GOOGLE_SERVICES_PLIST`).

| Phone | Build the development app |
|---|---|
| Android, on this computer | `npm run android` (needs Android Studio; or `npx eas-cli build --profile development --platform android`) |
| iPhone, from Windows | a paid Apple Developer account, then `npx eas-cli device:create` once for the phone and `npx eas-cli build --profile development --platform ios` |

`app.json` builds Android with Kotlin 2.3: Firebase's Android library cannot be read by the Kotlin 2.2 that Expo SDK 58
uses by default. A local Android build also needs well over 10 GB of free disk space.

Rebuild only when native packages or `app.json` change. For everyday work, start the bundler and open the installed
app:

```bash
npm install
# the API address: a phone needs your computer's network address; the Android emulator uses 10.0.2.2
echo EXPO_PUBLIC_API_URL=http://192.168.1.10:4000 > .env.local
npm start          # then open the installed development app
npm run typecheck
npx expo lint
```

### Testing without real SMS, then switching to SMS

Firebase's **phone numbers for testing** work on the free Spark plan and send nothing. Add up to 10 under
Authentication, Sign-in method, Phone, each with a fixed 6-digit code. Then add this line to the app's `.env` and
restart `npm start`:

```
EXPO_PUBLIC_FIREBASE_TEST_NUMBERS=true
```

The setting also skips Firebase's genuine-app check, so only the test numbers work while it is on. It has no effect in
`preview` or `production` builds. The codes live only in the Firebase console, never in this code. Anyone who knows a
test number and its code can sign in as that number, so use them for test accounts only.

**Expo Go:** it has no Firebase native code, so in test mode only it signs in through Firebase's HTTPS service
instead (`src/lib/phoneAuthExpoGo.ts`). Add the project's API key (`API_KEY` in `GoogleService-Info.plist`) to `.env`
as `EXPO_PUBLIC_FIREBASE_API_KEY`, keep `EXPO_PUBLIC_FIREBASE_TEST_NUMBERS=true`, and start with
`npx expo start --go`. Only test numbers work, no SMS is sent, and `preview` and `production` builds never use this.
It tests the screens and the API, not the native library: test that in the installed app.

**To send real SMS later**, with no change to the code or the sign-in screens: switch the Firebase project to the
Blaze plan, allow India in the SMS region policy, add the build's SHA-1 and SHA-256 fingerprints to the Android app in
the console (for iPhone, upload the APNs key), remove the line above, and remove the test numbers from the console.

Cloud `preview` and `production` builds contain the code, so give EAS `EXPO_PUBLIC_API_URL` (the https API address) for
them. Neither app has a web version.

## Signing in

1. In the admin panel, add the person under Staff with their **mobile number**, give them a branch and invite
   them with a role. They accept the invitation and set a password.
2. In the app, they enter that mobile number and password, then the 6-digit code Firebase sends to that number.

The app's sign-in routes refuse web browsers. Sessions end after 12 hours idle or 7 days. If two people share a mobile number,
neither can sign in with it until the staff records are corrected.

## What each workspace does

- **Reception:** today's desk, appointments (confirm, check in, reschedule, cancel, no-show), booking into real
  open slots, registration with a duplicate check, patient files, walk-in tokens and the queue board.
- **Doctor:** today's patients and schedule, chart and history, the consultation (notes, vitals, assessment,
  prescription, investigation orders, referral, care plan, follow-up, signing), result review, alerts, the
  clinical inbox, and the account screens.
- **Nurse:** today's queue, vital signs entry, specimen collection, chart alerts and notifications, and a
  preparation view of each checked-in patient.

Every role also has its own **attendance, leave, salary and advances**, notifications and help. These show only
the signed-in person's records. Staff can confirm they received a salary advance, which starts its recovery from
pay.

On the attendance screen, staff **check in and check out** at a branch they are assigned to. The server sets the
date and time; the phone's location is not checked. There is one check-in and check-out per branch per day, and a
shift can be closed up to 16 hours after it began, so a night shift can end after midnight. A check-in more than
15 minutes after the person's own consulting hours start is marked Late; people without personal hours are marked
Present. A forgotten check-out is shown as missing until an administrator adds it.

Workspace screens update on their own when records change on another device or in the admin panel. Attendance,
leave and pay reload when you open them.

## Not available yet

These screens say so instead of pretending: collecting payments in the app, messaging with patients or the care
team, dictation, rooming and patient transfers, nursing handoff notes and escalations, ward tasks, and slot
blocking by doctors. Vital readings outside the usual range are highlighted for the nurse, but nothing is sent.
Staff cannot check in or out, request leave or an advance, send a support request, download a PDF payslip or
choose notification channels.

## Layout

| Folder | Contents |
| --- | --- |
| `src/app` | Screens and navigation (one file per route; see also `reception/` and `nurse/`) |
| `src/components` | Shared layout, form and UI components |
| `src/features` | Code used by one area; `reception/desk.tsx`, `doctor/clinical.ts` and `nurse/ward.ts` hold each workspace's API types and logic |
| `src/state` | The signed-in session, live updates and unsent consultation drafts |
| `src/lib`, `src/hooks` | The API client, live stream, data loading and validation |
| `src/data` | The consultation steps, how a staff member is shown, and the help answers |
| `src/theme` | Colours and the icon list |
| `assets` | Icons and images from the design |

Reception, nurse and the shared staff screens use the Material icon set in `@expo/vector-icons`. The
attendance, leave and pay screens use Inter, as designed.

In a web build the session token is kept in memory only, so reloading the page signs out.
