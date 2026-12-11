const items = new Map();
// Every write, in order, so tests can check how often a key was created.
export const writes = [];
export const AFTER_FIRST_UNLOCK = 0;
export async function getItemAsync(key) { return items.get(key) ?? null; }
let gate = null;
export async function setItemAsync(key, value) {
  if (gate?.key === key) {
    const held = gate;
    gate = null;
    held.reached();
    await held.released;
  }
  writes.push(key);
  items.set(key, value);
}
// Test helper: suspend the next write of `key` until `release()`, as a slow Keychain would.
export function holdNextWrite(key) {
  let reached = () => {};
  let release = () => {};
  const arrived = new Promise((resolve) => { reached = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  gate = { key, reached, released };
  return { arrived, release };
}
export async function deleteItemAsync(key) { items.delete(key); }
// Test helper: forget everything except the ledger key.
export function reset() { for (const key of [...items.keys()]) if (key !== 'peanut.ledger.key') items.delete(key); }
