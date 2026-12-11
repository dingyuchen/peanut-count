import { requireOptionalNativeModule } from 'expo';
import type { Passkeys } from './auth';

// The local passkey module (modules/passkey). Missing in builds without it, such as Expo Go.
export const passkeys: Passkeys | null = requireOptionalNativeModule<Passkeys>('Passkey');
