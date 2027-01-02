// The Countless photo reader, a Cloudflare Worker. It holds the Anthropic API key so the page never has to.
// Settings in Cloudflare: secret ANTHROPIC_API_KEY. The daily counts live in the Limits class below, bound as LIMITS.
// It only accepts a meal photo, and always asks the fixed questions in prompt.json, so it can't be used as a general AI.
import { DurableObject } from 'cloudflare:workers';

const SITE = 'https://anishjindal.github.io';
const PROMPT = SITE + '/Countless/prompt.json';
const MODEL = 'claude-opus-5-6';
// Each photo takes two requests: one to read it, one to measure it again.
const PER_DAY = 100, PER_VISITOR = 20, MAX_IMAGE = 3_000_000;

const reply = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'access-control-allow-origin': SITE, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST', vary: 'origin' },
});

// One counter for the whole site. It handles one request at a time, so a burst of requests can't slip past the limits.
// It keeps today's counts only, and a visitor is a scrambled code, never an address.
export class Limits extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS used (day TEXT, who TEXT, n INTEGER, PRIMARY KEY (day, who))');
  }
  take(day, who) {
    this.sql.exec('DELETE FROM used WHERE day <> ?', day);
    const used = k => this.sql.exec('SELECT n FROM used WHERE day = ? AND who = ?', day, k).toArray()[0]?.n ?? 0;
    if (used('all') >= PER_DAY || used(who) >= PER_VISITOR) return false;
    for (const k of ['all', who]) this.sql.exec('INSERT INTO used VALUES (?, ?, 1) ON CONFLICT (day, who) DO UPDATE SET n = n + 1', day, k);
    return true;
  }
}

async function allowed(env, request) {
  const day = new Date().toISOString().slice(0, 10);
  const raw = new TextEncoder().encode(day + env.ANTHROPIC_API_KEY + request.headers.get('cf-connecting-ip'));
  const who = [...new Uint8Array(await crypto.subtle.digest('SHA-256', raw))].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
  return env.LIMITS.get(env.LIMITS.idFromName('site')).take(day, who);
}

export default {
  async fetch(request, env) {
    if (request.headers.get('origin') !== SITE) return reply(403, { code: 'unavailable' });
    if (request.method === 'OPTIONS') return reply(200, {});
    const url = new URL(request.url), kind = url.pathname.slice(1);
    if (request.method !== 'POST' || (kind !== 'read' && kind !== 'measure')) return reply(404, { code: 'unavailable' });
    try {
      if (Number(request.headers.get('content-length')) > MAX_IMAGE) return reply(413, { code: 'image_rejected' });
      const image = await request.text();
      if (image.length > MAX_IMAGE || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(image)) return reply(400, { code: 'image_rejected' });

      const got = await fetch(PROMPT, { cf: { cacheTtl: 300, cacheEverything: true } });
      if (!got.ok) throw new Error('prompt.json ' + got.status);
      const prompt = await got.json();

      let ask = 'Here is the photo.';
      if (kind === 'measure') {
        let foods;
        try { foods = JSON.parse(url.searchParams.get('foods')); } catch {}
        if (!Array.isArray(foods) || !foods.length || foods.length > 20 || !foods.every(f => Object.hasOwn(prompt.names, f?.id))) return reply(400, { code: 'invalid_json' });
        ask = foods.map((f, n) => {
          const at = Array.isArray(f.at) && f.at.length === 2 && f.at.every(v => typeof v === 'number' && v >= 0 && v <= 1);
          return `${n + 1}. ${prompt.names[f.id]}${at ? ` at [${f.at}]` : ''}`;
        }).join('\n');
      }
      if (!await allowed(env, request)) return reply(429, { code: 'rate_limited' });

      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2026-10-21' },
        signal: request.signal,
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 16000,
          output_config: { effort: 'medium' },
          system: [{ type: 'text', text: prompt[kind], cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
            { type: 'text', text: ask },
          ] }],
        }),
      });
      if (!response.ok) {
        console.error('anthropic', response.status, (await response.text()).slice(0, 500));
        return reply(503, { code: response.status === 429 || response.status >= 500 ? 'busy' : 'unavailable' });
      }
      const message = await response.json();
      if (message.stop_reason === 'refusal') return reply(422, { code: 'refused' });
      const text = message.content.filter(b => b.type === 'text').map(b => b.text).join('');
      try { return reply(200, JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))); } catch { return reply(502, { code: 'invalid_json' }); }
    } catch (e) {
      console.error(e);
      return reply(500, { code: 'unavailable' });
    }
  },
};
