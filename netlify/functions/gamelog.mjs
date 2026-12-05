// PIC-ASS-O — admin játéknapló (v4.66)
// Az admin (x-admin-session fejléccel) lekérheti a játékszerverről az összes befejezett játékot,
// a vendégek beceneveivel együtt: mikor, kik játszottak, mennyi pontot értek el.
//   POST {}   + x-admin-session -> { ok, keepDays, logSince, items:[{ at, start, legacy?, players:[{ name, score, reg }] }] }
// A kérést a Netlify aláírja (mint a kitiltásnál), a játékszerver csak az aláírt kérésre válaszol.
// A napló a játékszerveren 90 napig él; az adatvédelmi tájékoztató ezt mondja.
import { json } from '../lib/util.mjs';
import { isAdminRequest } from '../lib/adminauth.mjs';
import { signPayload } from '../lib/account.mjs';

const GAME_SERVER_URL = String(process.env.GAME_SERVER_URL || 'https://picasso.taile8c93.ts.net').replace(/\/+$/, '');

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (req.headers.get('sec-fetch-site') === 'cross-site') return json({ error: 'forbidden' }, 403);
  if (!(await isAdminRequest(req))) return json({ error: 'unauthorized' }, 401);
  try {
    const proof = await signPayload({ games: true, e: Date.now() + 2 * 60000 });
    const r = await fetch(GAME_SERVER_URL + '/api/admin/games', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof }), signal: AbortSignal.timeout(8000) });
    if (!r.ok) return json({ error: 'A játékszerver nem engedte át a kérést (' + r.status + '). Lehet, hogy még a régi verzió fut rajta.' }, 502);
    return json(await r.json());
  } catch (e) {
    return json({ error: 'A játékszerver most nem érhető el.' }, 502);
  }
};
