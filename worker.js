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
    const ACTIONS = ['/lock', '/extend', '/status', '/schedule', '/unschedule'];
    if (request.method === 'POST' && ACTIONS.includes(pathname)) {
      const body = (await request.json().catch(() => null)) || {};
      if (env.APP_PASSWORD && body.password !== env.APP_PASSWORD) return reply('Wrong password.', 401);
      const locks = env.LOCKS.get(env.LOCKS.idFromName('main'));
      if (pathname === '/status') return Response.json(await locks.list());
      if (pathname === '/unschedule') {
        const r = await locks.unschedule(String(body.id));
        return reply(r.message, r.status);
      }

      const domains = [...new Set([].concat(body.domains || body.domain || []).map(cleanDomain))];
      if (!domains.length || domains.length > 8 || !domains.every(d => d.includes('.'))) {
        return reply('Choose 1 to 8 sites, like youtube.com.', 400);
      }
      if (pathname === '/schedule') {
        const { start, end, zone } = body;
        const time = /^([01]\d|2[0-3]):[0-5]\d$/;
        const mins = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
        const length = time.test(start) && time.test(end) ? (mins(end) - mins(start) + 1440) % 1440 : 0;
        try { clock(zone); } catch { return reply('Unknown time zone.', 400); }
        if (!length || length > 1380) return reply('Pick a start and end time, at most 23 hours apart.', 400);
        const r = await locks.addSchedule({ domains, start, end, zone });
        return reply(r.message, r.status);
      }
      const minutes = Number(body.minutes);
      if (!(minutes > 0 && minutes <= 10080)) return reply('Enter 1 to 10080 minutes.', 400);
      const r = pathname === '/lock' ? await locks.lock(domains, minutes) : await locks.extend(domains[0], minutes);
      return reply(r.message, r.status);
    }
    return new Response('Not found', { status: 404 });
  }
};

// The time right now, as HH:MM, where the person is
const clock = zone => new Intl.DateTimeFormat('en-GB', {
  timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}).format(new Date());

const isOn = s => {
  const now = clock(s.zone);
  return s.start < s.end ? now >= s.start && now < s.end : now >= s.start || now < s.end;
};

// Saves locks and schedules, and wakes itself up when something needs to change
export class Locks extends DurableObject {
  queue = Promise.resolve();

  // Run changes one at a time, so a lock and an unlock never overlap
  run(job) {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  async nextdns(method, url, body) {
    try {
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
    } catch (err) {
      console.error(method, url, err);
      return false;
    }
  }

  async all(prefix) {
    const found = await this.ctx.storage.list({ prefix });
    return new Map([...found].map(([key, value]) => [key.slice(prefix.length), value]));
  }

  // Make NextDNS match what should be blocked right now
  async sync() {
    const locks = await this.all('lock:');
    const applied = await this.all('applied:');
    const schedules = await this.all('schedule:');
    const wanted = new Set([...locks].filter(([, l]) => l.until > Date.now()).map(([d]) => d));
    for (const s of schedules.values()) if (isOn(s)) s.domains.forEach(d => wanted.add(d));
    let failed = false;

    for (const domain of wanted) {
      if (applied.get(domain)?.ok) continue;
      await this.ctx.storage.put(`applied:${domain}`, { ok: false });
      const entries = [['/denylist', domain]];
      if (SERVICES[domain]) entries.push(['/parentalControl/services', SERVICES[domain]]);
      let ok = true;
      for (const [list, id] of entries) {
        const done =
          (await this.nextdns('POST', list, { id, active: true })) ||
          (await this.nextdns('PATCH', `${list}/${encodeURIComponent(id)}`, { active: true }));
        ok = ok && done;
      }
      await this.ctx.storage.put(`applied:${domain}`, { ok });
      failed = failed || !ok;
    }

    // Locks saved by the previous version have no "applied" record, so check both
    const stillUsed = new Set([...wanted].map(d => SERVICES[d]));
    for (const domain of new Set([...applied.keys(), ...locks.keys()])) {
      if (wanted.has(domain)) continue;
      let ok = await this.nextdns('DELETE', `/denylist/${encodeURIComponent(domain)}`);
      const service = SERVICES[domain];
      if (service && !stillUsed.has(service)) {
        ok = (await this.nextdns('DELETE', `/parentalControl/services/${service}`)) && ok;
      }
      if (ok) await this.ctx.storage.delete([`applied:${domain}`, `lock:${domain}`]);
      else failed = true;
    }

    const times = [...locks.values()].map(l => l.until).filter(t => t > Date.now());
    if (schedules.size || failed) times.push((Math.floor(Date.now() / 60000) + 1) * 60000 + 500);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }

  alarm() {
    return this.run(() => this.sync());
  }

  async list() {
    const now = Date.now();
    return {
      locks: [...await this.all('lock:')].filter(([, l]) => l.until > now)
        .map(([domain, l]) => ({ domain, until: l.until })).sort((a, b) => a.until - b.until),
      schedules: [...await this.all('schedule:')].map(([id, s]) => ({ id, ...s, on: isOn(s) }))
    };
  }

  lock(domains, minutes) {
    return this.run(async () => {
      for (const domain of domains) {
        // Locking again can lengthen a lock but never shorten it
        const old = await this.ctx.storage.get(`lock:${domain}`);
        await this.ctx.storage.put(`lock:${domain}`, { until: Math.max(Date.now() + minutes * 60000, old?.until || 0) });
        await this.ctx.storage.delete(`applied:${domain}`);
        await this.ctx.storage.put(`applied:${domain}`, { ok: false });
      }
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      await this.sync();
      return this.result(domains, `Locked ${domains.join(', ')}.`);
    });
  }

  extend(domain, minutes) {
    return this.run(async () => {
      const lock = await this.ctx.storage.get(`lock:${domain}`);
      if (!lock || lock.until <= Date.now()) return { status: 404, message: 'That lock has already ended.' };
      const until = Math.min(lock.until + minutes * 60000, Date.now() + 10080 * 60000);
      await this.ctx.storage.put(`lock:${domain}`, { until });
      await this.sync();
      return { status: 200, message: `Added ${minutes} minutes to ${domain}.` };
    });
  }

  addSchedule(schedule) {
    return this.run(async () => {
      if ((await this.all('schedule:')).size >= 5) return { status: 400, message: 'You can have up to 5 schedules.' };
      await this.ctx.storage.put(`schedule:${crypto.randomUUID()}`, schedule);
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      await this.sync();
      return this.result(isOn(schedule) ? schedule.domains : [], 'Schedule saved.');
    });
  }

  unschedule(id) {
    return this.run(async () => {
      const s = await this.ctx.storage.get(`schedule:${id}`);
      if (s && isOn(s)) return { status: 409, message: 'This schedule is on now. Delete it after it ends.' };
      await this.ctx.storage.delete(`schedule:${id}`);
      await this.sync();
      return { status: 200, message: 'Schedule deleted.' };
    });
  }

  async result(domains, message) {
    for (const d of domains) {
      if (!(await this.ctx.storage.get(`applied:${d}`))?.ok) {
        return { status: 500, message: 'NextDNS did not accept the whole block. It will try again in a minute.' };
      }
    }
    return { status: 200, message };
  }
}
