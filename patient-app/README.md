# Clinic OS: Patient App

The patient-facing mobile app, built with Expo (SDK 58), Expo Router and NativeWind.

The app is being connected to the ClinicOS API in stages (see
[`../docs/integration-plan.md`](../docs/integration-plan.md)).

| Connected to the API | Still sample data |
| --- | --- |
| Sign-in and registration, profile, consent choices, signed-in devices, log out, connected clinics, home, finding clinics, booking, appointments, rescheduling, cancelling, notifications, live updates, health records (consultations, prescriptions, orders, lab reports, care plans, history), refill requests, help requests | Notification preferences |

**Do not release it to patients yet.** A signed-in person still sees sample records on the
screens in the second column. The language choice is also still kept on the device only.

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

## Online payments (Razorpay)

When a clinic has connected Razorpay in the admin panel, Review & Pay offers **Pay online now** beside paying at the clinic.
Everything secret stays on the API: the app receives only the public key ID and the order it should open.

- **Native checkout needs a new build.** `react-native-razorpay` is a native package. Expo Go does not contain it, so
  there the app shows Razorpay's web checkout inside the app instead (`src/features/payments/WebCheckout.tsx`).
- **The app never decides that a payment succeeded.** After the checkout closes for any reason, it asks the API, which
  checks the signature and Razorpay's own record. If the app is closed or offline, the API finds out from the webhook
  or its own check, and the payment screen shows the result when it is opened again.
- **Screens:** `src/app/payments/index.tsx` (history), `src/app/payments/[id].tsx` (paying, status, receipt, refunds).
  The logic is in `src/features/payments`.

To test, connect Razorpay **test** keys to a separate test clinic (see "Online payments" in `../backend/README.md`),
then try these on each platform. None of them moves money.

| Case | How |
| --- | --- |
| Success | UPI ID `success@razorpay`, or a Razorpay test card |
| Failure, then retry | UPI ID `failure@razorpay`, then pay again from the same screen |
| Cancelled | Close the checkout; the payment screen offers to pay again until the time is released |
| App closed during checkout | Force-stop the app after paying, then reopen it: Home links to the payment |
| No network | Turn on airplane mode after paying; the screen updates once the network returns |
| Duplicate attempts | Press Pay twice, and try to book the same visit again |
| Refund | Refund part, then the rest, in the admin panel; both appear on the receipt |

## Trying the flows

- **Verification code:** Firebase sends it by SMS. A "phone number for testing" added in the Firebase console takes
  its fixed code without an SMS.
- **Connecting a clinic record:** in the admin panel, either list the branch under Configuration so a
  record with the same mobile number and date of birth connects by itself, or issue a connection code
  on the patient's record and enter it under Profile, then Connect Another Clinic.
- **Booking:** a clinic appears once a branch is listed (Configuration, Patient app). For it to take bookings,
  turn on *Accepts bookings from the patient app* for a therapist (Staff, OPD schedule) with hours at that
  branch, and *Patients can book this in the patient app* for an active service in the same department
  (Billing, Services). Booking registers a new patient when the clinic has no record of them; it asks for a
  desk code when a record might already be theirs.
- **Live updates:** while the app is open, changes the clinic makes appear without pulling to refresh.
- **Web build:** `react-native-web` is not a dependency. To try the app in a browser, install it first and
  add the web address to `CORS_ORIGINS` on the API. A browser forgets the sign-in on reload.
- **Health records:** shown once the clinic releases them: consultations when signed, prescriptions when issued, test results after a doctor's review, care plans without the care team's review notes.
- **Refills and help:** refill requests go to the clinic's pharmacy queue (admin panel, Pharmacy, Refill Requests); help requests go to its help inbox (Patients, Help Requests). Replies come back in the app.
- **Sample data:** the notification preferences screen still shows sample content.

Actions that need a service (downloads, calendar and wallet sync, spoken guidance,
location) show a short message saying they are not available yet.

## Layout

| Folder | Contents |
| --- | --- |
| `src/app` | Screens and navigation (one file per route) |
| `src/components` | Shared layout, form and UI components |
| `src/features` | Components used by one area of the app |
| `src/data` | Sample records for screens not yet connected |
| `src/state` | Signed-in session, live updates, and the choices made while booking |
| `src/lib`, `src/hooks` | Dates, validation and small helpers |
| `src/theme` | Colours and the icon list |
| `assets` | Icons and photos exported from the design |

`src/theme/icons.ts` lists the files in `assets/icons` with their design sizes. Add an
entry there when you add an icon.
