import { DurableObject } from 'cloudflare:workers';
import page from './index.html';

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
    if (request.method === 'GET' && pathname === '/') {
      return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (request.method === 'POST' && pathname === '/lock') {
      const body = await request.json().catch(() => ({}));
      if (!env.APP_PASSWORD || body.password !== env.APP_PASSWORD) {
        return reply('Wrong password.', 401);
      }
      const domain = cleanDomain(body.domain || '');
      const minutes = Number(body.minutes);
      if (!domain.includes('.') || !(minutes > 0 && minutes <= 10080)) {
        return reply('Enter a site like youtube.com and 1 to 10080 minutes.', 400);
      }
      return env.LOCKS.get(env.LOCKS.idFromName('main')).lock(domain, minutes)
        .then(r => reply(r.message, r.status));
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

  async lock(domain, minutes) {
    const service = SERVICES[domain];
    const entries = [['/denylist', domain]];
    if (service) entries.push(['/parentalControl/services', service]);

    // Save the unlock time first, so a block is never left without one
    await this.ctx.storage.put(`lock:${domain}`, { until: Date.now() + minutes * 60000, entries });
    await this.schedule();

    let all = true;
    for (const [list, id] of entries) {
      const done =
        (await this.nextdns('POST', list, { id, active: true })) ||
        (await this.nextdns('PATCH', `${list}/${encodeURIComponent(id)}`, { active: true }));
      all = all && done;
    }
    if (!all) return { status: 500, message: 'NextDNS did not accept the whole block. Check the Cloudflare logs.' };
    return { status: 200, message: `Locked ${domain} (${service ? 'website and app' : 'website'}) for ${minutes} minutes!` };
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
