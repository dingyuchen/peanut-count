import * as Crypto from 'expo-crypto';

// UUIDv7 (RFC 9562 §5.7): 48-bit Unix milliseconds, then 74 random bits. Ids made by
// this app sort in creation order: within one millisecond the 12-bit `rand_a` field is
// a counter (RFC 9562 §6.2, method 1), and a clock that steps back never reorders ids.

let lastMs = -1;
let counter = 0;

export type RandomBytes = (count: number) => Uint8Array;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export function uuidv7(now: number = Date.now(), random: RandomBytes = Crypto.getRandomBytes): string {
  const bytes = random(10);
  let ms = Math.max(Math.floor(now), lastMs);
  if (ms === lastMs) {
    counter += 1;
    // 4096 ids in one millisecond: borrow the next millisecond instead of wrapping.
    if (counter > 0xfff) {
      ms += 1;
      counter = bytes[0] & 0x7ff;
    }
  } else {
    // Start each millisecond in the lower half, leaving room to count up.
    counter = ((bytes[0] << 8) | bytes[1]) & 0x7ff;
  }
  lastMs = ms;
  const out = new Uint8Array(16);
  let time = ms;
  for (let index = 5; index >= 0; index--) {
    out[index] = time % 256;
    time = Math.floor(time / 256);
  }
  out[6] = 0x70 | (counter >> 8);
  out[7] = counter & 0xff;
  out[8] = 0x80 | (bytes[2] & 0x3f);
  out.set(bytes.subarray(3, 10), 9);
  const text = hex(out);
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}
