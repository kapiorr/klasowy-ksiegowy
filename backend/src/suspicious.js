import jwt from 'jsonwebtoken';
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
      // Odmowy będące częścią normalnego przepływu (step-up, brak MFA) to nie skanowanie
      if (res.locals.oczekiwanaOdmowa || !countable(res.statusCode, path)) return;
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

// ── Strażnik endpointów backupu ──────────────────────────────────────────────
// Backup (pobranie, odtworzenie, uruchomienie) jest tylko dla admina. Każda inna próba
// jest logowana i zgłaszana mailem; właściwe odrzucenie (401/403) robi dalej requireAdmin.
// Blokada IP tylko, gdy ZALOGOWANY nie-admin wywoła akcję zapisującą (POST, np. restore):
// UI backupu dla niego nie istnieje, więc to celowa próba. Brak tokenu nie blokuje,
// bo może to być admin z wygasłą sesją.
const backupAlertDedup = new Map(); // "ip|login" -> timestamp
const BACKUP_ALERT_EVERY_MS = 10 * 60 * 1000;

export function backupGuard(req, res, next) {
  let login = null;
  let rola = null;
  let tokenOk = false;
  try {
    const header = req.headers.authorization;
    const token = req.cookies?.token || (header?.startsWith('Bearer ') ? header.slice(7) : null);
    if (token) {
      const d = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      login = d.login || null;
      rola = d.rola || null;
      tokenOk = true;
    }
  } catch { /* nieważny / wygasły token */ }

  if (tokenOk && rola === 'admin') return next();

  const ip = getIP(req);
  const zasob = `${req.method} ${cleanPath((req.originalUrl || '').split('?')[0])}`;
  const kto = tokenOk ? `zalogowany użytkownik z rolą „${cleanPath(rola, 30)}”` : 'brak ważnego tokenu (niezalogowany lub wygasła sesja)';

  log({
    ip, login_proba: login, akcja: 'backup_nieautoryzowany', zasob, sukces: false,
    szczegoly: `Próba dostępu do backupu bez uprawnień admina — ${kto}: ${zasob}`,
  }).catch(() => {});

  const now = Date.now();
  const key = `${ip}|${login || ''}`;
  const last = backupAlertDedup.get(key);
  if (!last || now - last > BACKUP_ALERT_EVERY_MS) {
    backupAlertDedup.set(key, now);
    if (backupAlertDedup.size > 2000) {
      for (const [k, t] of backupAlertDedup) if (now - t > BACKUP_ALERT_EVERY_MS) backupAlertDedup.delete(k);
    }
    sendAdminAlert(login, ip, [
      { typ: 'Żądanie', wartosc: zasob },
      { typ: 'Kto', wartosc: kto },
    ], 'backup_nieautoryzowany').catch(() => {});
  }

  if (tokenOk && req.method === 'POST') {
    autoBlockIp({
      ip, login, zasob,
      powod: `Próba odtworzenia/uruchomienia backupu bez uprawnień admina (${zasob})`,
      godziny: HONEYPOT_BLOCK_HOURS,
    }).catch(() => {});
  }
  next(); // requireAdmin zwróci 401/403
}
