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
  // GMX and WEB.DE (mail.com's own domains are listed below)
  'gmx.com', 'gmx.net', 'gmx.de', 'gmx.at', 'gmx.ch', 'web.de', 't-online.de',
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

// Every address domain mail.com offers its users (https://www.mail.com/mail/domains/, 142 domains, read
// 2026-12-10). Any of them can carry a mail.com signature for an arbitrary account.
const mailComDomains = [
  '2trom.com', 'accountant.com', 'acdcfan.com', 'activist.com', 'adexec.com', 'africamail.com', 'alumni.com',
  'angelic.com', 'archaeologist.com', 'arcticmail.com', 'artlover.com', 'asia.com', 'atheist.com',
  'australiamail.com', 'bartender.net', 'berlin.com', 'bikerider.com', 'birdlover.com', 'boardermail.com',
  'brazilmail.com', 'brew-master.com', 'bsdmail.com', 'californiamail.com', 'catlover.com', 'cheerful.com',
  'chef.net', 'chemist.com', 'chinamail.com', 'clubmember.org', 'collector.org', 'columnist.com', 'comic.com',
  'consultant.com', 'contractor.net', 'counsellor.com', 'cutey.com', 'cyber-wizard.com', 'cyberdude.com',
  'cybergal.com', 'cyberservices.com', 'dallasmail.com', 'dbzmail.com', 'diplomats.com', 'disciples.com',
  'discofan.com', 'doglover.com', 'doramail.com', 'dr.com', 'dublin.com', 'dutchmail.com', 'elvisfan.com',
  'email.com', 'engineer.com', 'englandmail.com', 'europe.com', 'europemail.com', 'execs.com', 'financier.com',
  'fireman.net', 'galaxyhit.com', 'gardener.com', 'geologist.com', 'germanymail.com', 'graduate.org',
  'graphic-designer.com', 'greenmail.net', 'hackermail.com', 'hairdresser.net', 'hilarious.com', 'hiphopfan.com',
  'iname.com', 'innocent.com', 'irelandmail.com', 'israelmail.com', 'italymail.com', 'keromail.com',
  'kissfans.com', 'kittymail.com', 'koreamail.com', 'legislator.com', 'linuxmail.org', 'lobbyist.com',
  'lovecat.com', 'madonnafan.com', 'mail.com', 'marchmail.com', 'metalfan.com', 'mexicomail.com', 'minister.com',
  'moscowmail.com', 'munich.com', 'musician.org', 'muslim.com', 'myself.com', 'ninfan.com', 'nonpartisan.com',
  'null.net', 'nycmail.com', 'optician.com', 'orthodontist.net', 'pediatrician.com', 'petlover.com',
  'photographer.net', 'physicist.net', 'polandmail.com', 'politician.com', 'post.com', 'priest.com',
  'programmer.net', 'protestant.com', 'publicist.com', 'ravemail.com', 'realtyagent.com', 'reborn.com',
  'reggaefan.com', 'registerednurses.com', 'reincarnate.com', 'religious.com', 'repairman.com', 'safrica.com',
  'saintly.com', 'sanfranmail.com', 'scotlandmail.com', 'secretary.net', 'socialworker.net', 'sociologist.com',
  'songwriter.net', 'spainmail.com', 'swedenmail.com', 'swissmail.com', 'teachers.org', 'techie.com',
  'technologist.com', 'theplate.com', 'therapist.net', 'toke.com', 'toothfairy.com', 'torontomail.com',
  'tvstar.com', 'usa.com', 'uymail.com', 'webname.com',
]
for (const domain of mailComDomains) mailboxProviders.add(domain)

// Brands that run consumer mail under many country domains (yahoo.co.uk, hotmail.fr, outlook.sg, live.com.sg,
// yandex.ru), matched on the first label of the organizational domain.
const providerBrands = new Set(['gmail', 'yahoo', 'hotmail', 'outlook', 'live', 'msn', 'yandex', 'gmx', 'zoho'])

export function isMailboxProvider(domain: string) {
  const lower = domain.toLowerCase()
  const labels = lower.split('.')
  if (labels.some((_, i) => mailboxProviders.has(labels.slice(i).join('.')))) return true
  return providerBrands.has(organizationalDomain(lower).split('.')[0])
}
