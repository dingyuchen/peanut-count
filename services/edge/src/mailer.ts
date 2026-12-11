import type { Bindings } from './env'

export interface Mailer { send(email: string, url: string): Promise<void> }
export function mailer(env: Bindings): Mailer {
  return { async send(email, url) {
    await env.EMAIL.send({ from: env.MAIL_FROM, to: email, subject: 'Sign in to peanut-count',
      text: `Use this link within 15 minutes to sign in:\n\n${url}` })
  } }
}
