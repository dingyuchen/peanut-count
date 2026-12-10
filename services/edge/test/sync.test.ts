import { base, fetcher, login, verifyLink, requestLink, type Login } from './client'
import { syncConformance } from './conformance/sync'

type Account = Login & { email: string }
const account = async (): Promise<Account> => {
  const email = crypto.randomUUID() + '@example.org'
  return { ...await login(email), email }
}
const addDevice = async ({ email }: Account) => (await verifyLink(await requestLink(email))).json<Login>()

syncConformance(base, fetcher, account, addDevice)
