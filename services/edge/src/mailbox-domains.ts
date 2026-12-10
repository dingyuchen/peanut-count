import { organizationalDomain } from './email-policy'

// Public mailbox providers and forwarding relays can DKIM-sign mail for any account on their address domains,
// so none of them may be allowlisted as a bank sender. Verified users at these domains still forward manually.
const mailboxProviders = new Set([
  // Google, Microsoft, Apple, Yahoo, AOL
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'passport.com',
  'windowslive.com', 'icloud.com', 'mac.com', 'me.com', 'yahoo.com', 'ymail.com', 'rocketmail.com', 'aol.com',
  'aim.com', 'verizon.net',
  // Privacy-focused and independent providers
  'fastmail.com', 'fastmail.fm', 'proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'hey.com', 'tutanota.com',
  'tutanota.de', 'tuta.io', 'tuta.com', 'posteo.de', 'mailbox.org', 'runbox.com', 'zoho.com', 'zohomail.com',
  'zoho.in', 'zoho.eu',
  // mail.com family and GMX/WEB.DE
  'mail.com', 'email.com', 'usa.com', 'myself.com', 'consultant.com', 'post.com', 'gmx.com', 'gmx.net', 'gmx.de',
  'gmx.at', 'gmx.ch', 'web.de', 't-online.de',
  // China, Korea, Russia, India
  'qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sina.cn', 'sohu.com', 'aliyun.com',
  '139.com', '189.cn', 'naver.com', 'daum.net', 'hanmail.net', 'kakao.com', 'mail.ru', 'bk.ru', 'inbox.ru',
  'list.ru', 'internet.ru', 'ya.ru', 'rambler.ru', 'rediffmail.com',
  // European and US ISP mailboxes
  'libero.it', 'virgilio.it', 'orange.fr', 'wanadoo.fr', 'laposte.net', 'free.fr', 'sfr.fr', 'seznam.cz',
  'wp.pl', 'o2.pl', 'interia.pl', 'btinternet.com', 'sky.com', 'virginmedia.com', 'comcast.net', 'att.net',
  'sbcglobal.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net', 'singnet.com.sg',
  // Forwarding and alias relays
  'duck.com', 'mozmail.com', 'privaterelay.appleid.com', 'simplelogin.com', 'simplelogin.co', 'aleeas.com',
  'slmail.me', 'anonaddy.com', 'anonaddy.me', 'addy.io', 'passmail.net', 'passinbox.com',
])

// Brands that run consumer mail under many country domains (yahoo.co.uk, hotmail.fr, outlook.sg, live.com.sg,
// yandex.ru), matched on the first label of the organizational domain.
const providerBrands = new Set(['gmail', 'yahoo', 'hotmail', 'outlook', 'live', 'msn', 'yandex', 'gmx', 'zoho'])

export function isMailboxProvider(domain: string) {
  const lower = domain.toLowerCase()
  const labels = lower.split('.')
  if (labels.some((_, i) => mailboxProviders.has(labels.slice(i).join('.')))) return true
  return providerBrands.has(organizationalDomain(lower).split('.')[0])
}
