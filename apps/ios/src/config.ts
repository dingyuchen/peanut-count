import Constants from 'expo-constants';

const appDomain: unknown = Constants.expoConfig?.extra?.appDomain;
const scheme = Constants.expoConfig?.scheme;
if (typeof appDomain !== 'string' || !appDomain || typeof scheme !== 'string' || !scheme) {
  throw new Error('Missing app domain or scheme in Expo config.');
}

export const APP_DOMAIN = appDomain;
export const SHARE_EXTENSION_URL = `${scheme}://expo-sharing`;
// Passkeys require the configured app domain. A local Worker can still use emailed links.
export const DEFAULT_SERVER = process.env.EXPO_PUBLIC_SERVER_URL || `https://${APP_DOMAIN}`;
