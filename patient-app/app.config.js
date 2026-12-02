// The settings are in app.json. This adds the two files downloaded from the Firebase console (README, "Phone sign-in").
// A cloud build can point at them with file environment variables instead.
module.exports = ({ config }) => ({
  ...config,
  ios: { ...config.ios, googleServicesFile: process.env.GOOGLE_SERVICES_PLIST || './GoogleService-Info.plist' },
  android: { ...config.android, googleServicesFile: process.env.GOOGLE_SERVICES_JSON || './google-services.json' },
});
