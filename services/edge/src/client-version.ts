import type { Bindings } from './env'

// SemVer 2.0.0. Keep numbers as BigInt so even very large components compare exactly.
function parseVersion(value: string) {
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
  if (!match) return
  const pre = match[4]?.split('.')
  if (pre?.some(part => /^0[0-9]+$/.test(part))) return
  return { core: match.slice(1, 4).map(BigInt), pre }
}

type Version = NonNullable<ReturnType<typeof parseVersion>>

function below(client: Version, minimum: Version) {
  for (const [index, part] of client.core.entries()) {
    if (part !== minimum.core[index]) return part < minimum.core[index]
  }
  if (!client.pre || !minimum.pre) return !!client.pre && !minimum.pre
  for (const [index, part] of client.pre.entries()) {
    const other = minimum.pre[index]
    if (other === undefined) return false
    if (part === other) continue
    const numeric = /^[0-9]+$/.test(part)
    const otherNumeric = /^[0-9]+$/.test(other)
    if (numeric && otherNumeric) return BigInt(part) < BigInt(other)
    return numeric !== otherNumeric ? numeric : part < other
  }
  return client.pre.length < minimum.pre.length
}

export function syncVersion(request: Request, env: Bindings) {
  const min_client_version = env.MIN_CLIENT_VERSION
  const minimum = parseVersion(min_client_version)
  if (!minimum) throw new Error('Invalid MIN_CLIENT_VERSION configuration')
  const value = /^(?:ios|cli)\/(.+)$/.exec(request.headers.get('X-Peanut-Client') ?? '')?.[1]
  const client = value && parseVersion(value)
  return { min_client_version, tooOld: !!client && below(client, minimum) }
}
