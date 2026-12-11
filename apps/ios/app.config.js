// The passkey relying party and the magic-link host both use the edge's APP_DOMAIN.
const { build } = require('./eas.json');
const variants = {
  development: { name: 'Peanut Count Dev', suffix: '.dev', profile: 'development' },
  staging: { name: 'Peanut Count Staging', suffix: '.staging', profile: 'preview' },
  production: { name: 'Peanut Count', suffix: '', profile: 'production' },
};

module.exports = ({ config }) => {
  const key = process.env.APP_VARIANT || 'production';
  if (!Object.hasOwn(variants, key)) throw new Error(`Unknown APP_VARIANT: ${key}`);
  const variant = variants[key];
  const appDomain = process.env.EXPO_PUBLIC_APP_DOMAIN ||
    (process.env.APP_VARIANT ? build[variant.profile].env.EXPO_PUBLIC_APP_DOMAIN : 'ledger.example.com');
  return {
    ...config,
    name: variant.name,
    extra: { ...config.extra, appDomain },
    // The share extension opens its host by scheme. Keep installed variants distinct.
    scheme: `peanutcount${variant.suffix}`,
    ios: {
      ...config.ios,
      bundleIdentifier: `org.peanutcount.ios${variant.suffix}`,
      associatedDomains: [`webcredentials:${appDomain}`, `applinks:${appDomain}`],
    },
  };
};
