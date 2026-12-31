import { DurableObject } from 'cloudflare:workers';
import page from './index.html';
import icon192 from './icon-192.png';
import icon512 from './icon-512.png';

const MANIFEST = JSON.stringify({
  name: 'Site Blocker', short_name: 'Blocker', id: '/', start_url: '/', display: 'standalone',
  background_color: '#10243e', theme_color: '#10243e',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
  ]
});

// Keeps a copy of the page so the app still opens offline
const SW = `
self.addEventListener('install', e => e.waitUntil(caches.open('v1').then(c => c.add('/'))));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => caches.match('/')));
});`;

const file = (body, type) => new Response(body, { headers: { 'Content-Type': type } });

// Sites that NextDNS can also block as whole apps
const SERVICES = {
  'youtube.com': 'youtube',
  'tiktok.com': 'tiktok',
  'instagram.com': 'instagram',
  'facebook.com': 'facebook',
  'snapchat.com': 'snapchat',
  'whatsapp.com': 'whatsapp',
  'twitter.com': 'twitter',
  'x.com': 'twitter',
  'reddit.com': 'reddit',
  'netflix.com': 'netflix',
  'telegram.org': 'telegram',
  'discord.com': 'discord',
  'twitch.tv': 'twitch',
  'chatgpt.com': 'chatgpt'
};

function cleanDomain(input) {
  let d = String(input).trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .split(/[/?#]/)[0]
    .replace(/^(www|m)\./, '');
  if (!d.includes('.')) d = Object.keys(SERVICES).find(k => SERVICES[k] === d) || d;
  return d;
}

const reply = (message, status = 200) => Response.json({ message }, { status });

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET') {
      if (pathname === '/') return file(page, 'text/html; charset=utf-8');
      if (pathname === '/manifest.webmanifest') return file(MANIFEST, 'application/manifest+json');
      if (pathname === '/sw.js') return file(SW, 'text/javascript');
      if (pathname === '/icon-192.png') return file(icon192, 'image/png');
      if (pathname === '/icon-512.png') return file(icon512, 'image/png');
    }
    if (request.method === 'POST' && ['/lock', '/extend', '/status'].includes(pathname)) {
      const body = (await request.json().catch(() => null)) || {};
      if (env.APP_PASSWORD && body.password !== env.APP_PASSWORD) return reply('Wrong password.', 401);
      const locks = env.LOCKS.get(env.LOCKS.idFromName('main'));
      if (pathname === '/status') return Response.json({ locks: await locks.list() });

      const domain = cleanDomain(body.domain || '');
      const minutes = Number(body.minutes);
      if (!domain.includes('.') || !(minutes > 0 && minutes <= 10080)) {
        return reply('Enter a site like youtube.com and 1 to 10080 minutes.', 400);
      }
      const r = pathname === '/lock' ? await locks.lock(domain, minutes) : await locks.extend(domain, minutes);
      return reply(r.message, r.status);
    }
    return new Response('Not found', { status: 404 });
  }
};

// Saves unlock times permanently and wakes itself up when one is due
export class Locks extends DurableObject {
  async nextdns(method, url, body) {
    const res = await fetch(`https://api.nextdns.io/profiles/${this.env.NEXTDNS_PROFILE_ID}${url}`, {
      method,
      headers: { 'X-Api-Key': this.env.NEXTDNS_API_KEY, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body)
    });
    const text = await res.text();
    const gone = method === 'DELETE' && (res.status === 404 || text.includes('notFound'));
    const ok = gone || (res.ok && !text.includes('"errors"'));
    if (!ok) console.error(method, url, res.status, text);
    return ok;
  }

  async schedule() {
    const locks = await this.ctx.storage.list({ prefix: 'lock:' });
    if (!locks.size) return this.ctx.storage.deleteAlarm();
    const next = Math.min(...[...locks.values()].map(l => l.until));
    await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }

  async list() {
    const locks = await this.ctx.storage.list({ prefix: 'lock:' });
    return [...locks].map(([key, l]) => ({ domain: key.slice(5), until: l.until }))
      .sort((a, b) => a.until - b.until);
  }

  async extend(domain, minutes) {
    const lock = await this.ctx.storage.get(`lock:${domain}`);
    if (!lock) return { status: 404, message: 'That lock has already ended.' };
    const until = Math.min(Math.max(lock.until, Date.now()) + minutes * 60000, Date.now() + 10080 * 60000);
    await this.ctx.storage.put(`lock:${domain}`, { ...lock, until });
    await this.schedule();
    return { status: 200, message: `Added ${minutes} minutes to ${domain}.` };
  }

  async lock(domain, minutes) {
    const service = SERVICES[domain];
    const entries = [['/denylist', domain]];
    if (service) entries.push(['/parentalControl/services', service]);

    // Save the unlock time first, so a block is never left without one
    // Locking again can lengthen a lock but never shorten it
    const old = await this.ctx.storage.get(`lock:${domain}`);
    const until = Math.max(Date.now() + minutes * 60000, old?.until || 0);
    await this.ctx.storage.put(`lock:${domain}`, { until, entries });
    await this.schedule();

    let all = true;
    for (const [list, id] of entries) {
      const done =
        (await this.nextdns('POST', list, { id, active: true })) ||
        (await this.nextdns('PATCH', `${list}/${encodeURIComponent(id)}`, { active: true }));
      all = all && done;
    }
    if (!all) return { status: 500, message: 'NextDNS did not accept the whole block. Check the Cloudflare logs.' };
    return { status: 200, message: `Locked ${domain} (${service ? 'website and app' : 'website'}) for ${Math.ceil((until - Date.now()) / 60000)} minutes!` };
  }

  async alarm() {
    const locks = await this.ctx.storage.list({ prefix: 'lock:' });
    for (const [key, lock] of locks) {
      if (lock.until > Date.now()) continue;
      let all = true;
      for (const [list, id] of lock.entries) {
        const done = await this.nextdns('DELETE', `${list}/${encodeURIComponent(id)}`).catch(() => false);
        all = all && done;
      }
      if (all) await this.ctx.storage.delete(key);
      else await this.ctx.storage.put(key, { ...lock, until: Date.now() + 60000 });
    }
    await this.schedule();
  }
}
