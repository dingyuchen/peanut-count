// Public mailbox providers can authenticate any account on their hosted address domains.
const mailboxProviders = [
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'icloud.com', 'mac.com', 'me.com', 'yahoo.com', 'ymail.com', 'rocketmail.com',
  'yahoo.co.uk', 'yahoo.co.jp', 'yahoo.com.sg', 'aol.com', 'fastmail.com',
  'proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'gmx.com', 'gmx.de', 'hey.com',
]

export function isMailboxProvider(domain: string) {
  return mailboxProviders.some(provider => domain === provider || domain.endsWith('.' + provider))
}
