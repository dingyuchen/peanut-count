// The app domain is the edge's APP_DOMAIN (services/edge/wrangler.jsonc): the passkey
// relying party and the host of the magic-link universal links. Both need it in the
// app's associated domains, and the edge serves the matching apple-app-site-association.
// Set EXPO_PUBLIC_APP_DOMAIN when building for a real domain; the placeholder matches
// the edge's.
const appDomain = process.env.EXPO_PUBLIC_APP_DOMAIN || 'ledger.example.com';

module.exports = ({ config }) => ({
  ...config,
  ios: {
    ...config.ios,
    associatedDomains: [`webcredentials:${appDomain}`, `applinks:${appDomain}`],
  },
});
