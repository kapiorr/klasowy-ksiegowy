import db from './db.js';
import { log, getIP } from './logger.js';
import { sendAdminAlert } from './mailer.js';

// Wykrywanie podejrzanych zapytań i automatyczna, czasowa blokada IP.
// Blokady trafiają do tabeli `blokady` (sprawdza je middleware w index.js).

const WINDOW_MS = (parseInt(process.env.SUSPICIOUS_WINDOW_MIN, 10) || 10) * 60 * 1000;
const THRESHOLD = parseInt(process.env.SUSPICIOUS_THRESHOLD, 10) || 30;
const BLOCK_HOURS = parseInt(process.env.SUSPICIOUS_BLOCK_HOURS, 10) || 1;
export const HONEYPOT_BLOCK_HOURS = parseInt(process.env.HONEYPOT_BLOCK_HOURS, 10) || 24;

// IP, których nigdy nie blokujemy automatycznie (np. adres admina), po przecinku
const TRUSTED = (process.env.TRUSTED_IPS || '').split(',').map(s => s.trim()).filter(Boolean);

function isPrivateIp(ip) {
  if (!ip || ip === 'unknown') return true;
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip)
    || ip === '::1' || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip);
}

// Nie blokujemy adresów prywatnych/nieznanych — za proxy to mogłoby odciąć wszystkich
export function canAutoBlock(ip) {
  return !isPrivateIp(ip) && !TRUSTED.includes(ip);
}

// Bezpieczny, krótki opis ścieżki do logów i maili
export function cleanPath(p, max = 120) {
  return String(p || '').replace(/[^\x20-\x7e]/g, '?').slice(0, max);
}

const recentlyBlocked = new Map(); // ip -> timestamp (dedup równoległych requestów)

// Zablokuj IP na `godziny`, zapisz w logach i (opcjonalnie) wyślij alert mailem.
// Zwraca true, gdy blokada została nałożona.
export async function autoBlockIp({ ip, powod, godziny, zasob = null, login = null, typAlert = null, szczegoly = '' }) {
  if (!canAutoBlock(ip)) return false;

  const now = Date.now();
  const last = recentlyBlocked.get(ip);
  if (last && now - last < 60 * 1000) return false;
  recentlyBlocked.set(ip, now);
  if (recentlyBlocked.size > 5000) {
    for (const [k, t] of recentlyBlocked) if (now - t > 60 * 1000) recentlyBlocked.delete(k);
  }

  try {
    // Blokada stała (NULL) nie jest skracana; istniejąca czasowa tylko się wydłuża
    await db.query(
      `INSERT INTO blokady (typ, wartosc, powod, zablokowany_do)
       VALUES ('ip', $1, $2, NOW() + ($3::int * INTERVAL '1 hour'))
       ON CONFLICT (typ, wartosc) DO UPDATE SET
         powod = EXCLUDED.powod,
         zablokowany_do = CASE
           WHEN blokady.zablokowany_do IS NULL THEN NULL
           ELSE GREATEST(blokady.zablokowany_do, EXCLUDED.zablokowany_do)
         END`,
      [ip, powod, godziny]
    );
  } catch (err) {
    console.error('autoBlockIp error:', err.message);
    return false;
  }

  await log({
    ip, login_proba: login, akcja: 'auto_blokada_ip', zasob, sukces: false,
    szczegoly: `${powod} — blokada na ${godziny} h${szczegoly ? `. ${szczegoly}` : ''}`,
  }).catch(() => {});

  if (typAlert) {
    sendAdminAlert(login, ip, [
      { typ: 'Powód', wartosc: powod },
      { typ: 'Akcja', wartosc: `IP zablokowane na ${godziny} h` },
      ...(szczegoly ? [{ typ: 'Przykładowe żądania', wartosc: szczegoly }] : []),
    ], typAlert).catch(() => {});
  }
  return true;
}

// ── Licznik podejrzanych odpowiedzi (404 / 401 / 403) per IP ─────────────────
// Skanery i zgadywanie ścieżek/ID generują serię błędów, zwykły użytkownik nie.
// 401 z /api/auth/* pomijamy (nieudane logowania ma osobny mechanizm).
const counters = new Map(); // ip -> { start, count, paths:Set }

function countable(status, path) {
  if (status === 404) return true;
  if (status === 401 || status === 403) return !path.startsWith('/api/auth/');
  return false;
}

export function suspiciousTracker(req, res, next) {
  res.on('finish', () => {
    try {
      const path = (req.originalUrl || '').split('?')[0];
      if (!countable(res.statusCode, path)) return;
      const ip = getIP(req);
      if (!canAutoBlock(ip)) return;

      const now = Date.now();
      let e = counters.get(ip);
      if (!e || now - e.start > WINDOW_MS) {
        e = { start: now, count: 0, paths: new Set() };
        counters.set(ip, e);
        if (counters.size > 5000) {
          for (const [k, v] of counters) if (now - v.start > WINDOW_MS) counters.delete(k);
        }
      }
      e.count++;
      if (e.paths.size < 5) e.paths.add(`${req.method} ${cleanPath(path)} → ${res.statusCode}`);

      if (e.count === THRESHOLD) {
        autoBlockIp({
          ip,
          powod: `${THRESHOLD} podejrzanych odpowiedzi (404/401/403) w ciągu ${Math.round(WINDOW_MS / 60000)} min`,
          godziny: BLOCK_HOURS,
          zasob: cleanPath(path),
          login: req.user?.login || null,
          typAlert: 'podejrzane_zapytania',
          szczegoly: [...e.paths].join('; '),
        }).catch(() => {});
      }
    } catch { /* tracker nigdy nie może zepsuć odpowiedzi */ }
  });
  next();
}
