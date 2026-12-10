// Build-time settings (Expo inlines EXPO_PUBLIC_ variables). See app.config.js.
export const APP_DOMAIN = process.env.EXPO_PUBLIC_APP_DOMAIN || 'ledger.example.com';
// The sync server. Passkeys only work against the app domain; another server (such as
// `wrangler dev` on this Mac) can still sign in with an emailed link.
export const DEFAULT_SERVER = process.env.EXPO_PUBLIC_SERVER_URL || `https://${APP_DOMAIN}`;
