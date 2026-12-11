// Stands in for vitest when a Node test imports an edge test helper that also exports
// vitest-only utilities (services/edge/test/dkim-signer.ts). Those utilities are not used.
export const vi = {};
