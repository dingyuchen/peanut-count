import assert from 'node:assert/strict';
import { test } from 'node:test';
import Constants from 'expo-constants';

const cases = [
  { variant: undefined, domain: 'ledger.example.com', scheme: 'peanutcount' },
  { variant: 'development', domain: 'staging.example.com', scheme: 'peanutcount.dev', server: 'http://127.0.0.1:8787' },
  { variant: 'staging', domain: 'staging.example.com', scheme: 'peanutcount.staging' },
  { variant: 'production', domain: 'example.com', scheme: 'peanutcount' },
  { variant: 'staging', domain: 'other.example.test', scheme: 'peanutcount.staging', domainOverride: 'other.example.test' },
];

for (const [index, { variant, domain, scheme, server, domainOverride }] of cases.entries()) {
  test(`Expo entitlements and the JS bundle agree for ${variant ?? 'local'} at ${domain}`, async (t) => {
    for (const [key, value] of Object.entries({
      APP_VARIANT: variant, EXPO_PUBLIC_APP_DOMAIN: domainOverride, EXPO_PUBLIC_SERVER_URL: server,
    })) {
      const previous = process.env[key];
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    const publicConfig = Constants.expoConfig!;
    // Each case represents a fresh app launch with its build's Expo config.
    const module = new URL(`../src/config.ts?case=${index}`, import.meta.url);
    const runtime: typeof import('../src/config.ts') = await import(module.href);
    assert.deepEqual(publicConfig.ios?.associatedDomains, [`webcredentials:${domain}`, `applinks:${domain}`]);
    assert.equal(publicConfig.extra?.appDomain, runtime.APP_DOMAIN);
    assert.equal(runtime.DEFAULT_SERVER, server ?? `https://${domain}`);
    assert.equal(publicConfig.scheme, scheme);
    assert.equal(runtime.SHARE_EXTENSION_URL, `${scheme}://expo-sharing`);
  });
}
