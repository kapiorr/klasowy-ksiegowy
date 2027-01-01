import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { mailingLimiter } from './limiters.js';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import db from './db.js';
import { hashHaslo } from './crypto.js';
import { activityMiddleware, cleanOldLogs, getIP, getLogRetentionDays, log } from './logger.js';
import { requireAuth } from './middleware/auth.js';
import { startScheduler } from './scheduler.js';
import authRouter from './routes/auth.js';
import ucznowieRouter from './routes/ucznowie.js';
import uzytkownicyRouter from './routes/uzytkownicy.js';
import skladkiRouter from './routes/skladki.js';
import wplatyRouter from './routes/wplaty.js';
import wyplatyRouter from './routes/wyplaty.js';
import backupRouter, { RESTORE_PATHS } from './routes/backup.js';
import { jsonDomyslny, maWlasnyParser } from './bodyParsers.js';
import logiRouter from './routes/logi.js';
import statystykiRouter from './routes/statystyki.js';
import raportRouter from './routes/raport.js';
import mailingRouter from './routes/mailing.js';
import pushRouter from './routes/push.js';
import { captchaImage } from './captcha.js';
import { PASSWORD_REQUIREMENTS_TEXT } from './passwordPolicy.js';
import { encryptField, decryptField, hmacField } from './fieldCrypto.js';
import powiadomieniaRouter from './routes/powiadomienia.js';
import { suspiciousTracker, backupGuard, autoBlockIp, cleanPath, HONEYPOT_BLOCK_HOURS } from './suspicious.js';

const app = express();
const PORT = process.env.PORT || 3001;

// Trust proxy — aplikacja działa za Cloudflare Tunnel / nginx
app.set('trust proxy', 1);

// Nagłówki bezpieczeństwa
app.use(helmet({
  contentSecurityPolicy: false, // CSP ustawiony przez nginx
  crossOriginEmbedderPolicy: false,
}));

// CORS — tylko z dozwolonej domeny
app.use(cors({
  origin: process.env.APP_URL || false,
  credentials: true, // wymagane dla httpOnly cookie
}));

// Domyślnie małe ciało JSON (100 KB). Odtwarzanie backupu (100 MB), wypłaty z załącznikami (15 MB)
// i import CSV (1 MB) mają własne parsery, uruchamiane dopiero PO autoryzacji w routerach.
app.use((req, res, next) => (
  RESTORE_PATHS.includes(req.path) || maWlasnyParser(req) ? next() : jsonDomyslny(req, res, next)
));
app.use(cookieParser());

// Globalny rate limit — 200 requestów / 15 min per IP
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Za dużo requestów — spróbuj ponownie za chwilę' },
});
app.use(globalLimiter);

// Middleware blokady IP — sprawdza przed każdym requestem
app.use(async (req, res, next) => {
  // Pomijamy health check
  if (req.path === '/api/health') return next();
  const ip = getIP(req);
  try {
    const result = await db.query(
      `SELECT id FROM blokady WHERE typ='ip' AND wartosc=$1
       AND (zablokowany_do IS NULL OR zablokowany_do > NOW())`,
      [ip]
    );
    if (result.rows.length > 0) {
      // Zablokowany bot, który dalej pyta o pułapki, też czeka (tarpit)
      if (czyHoneypot(req.path)) await tarpit();
      return res.status(403).json({ blocked: true, error: 'Adres IP jest zablokowany' });
    }
  } catch {
    return res.status(503).json({ error: 'Błąd serwera — spróbuj ponownie' });
  }
  next();
});

// Middleware aktywności (przed routerami)
app.use(activityMiddleware);

// Licznik podejrzanych odpowiedzi (404/401/403) — auto-blokada IP skanerów
app.use(suspiciousTracker);


// GET /api/info — publiczne info o klasie (strona logowania)
app.get('/api/info', (req, res) => {
  res.json({
    class_name: process.env.CLASS_NAME || null,
    school_name: process.env.SCHOOL_NAME || null,
    privacy_controller: process.env.PRIVACY_CONTROLLER || null,
    privacy_contact: process.env.PRIVACY_CONTACT || null,
    log_retention_days: getLogRetentionDays(),
  });
});

// GET /api/config — ustawienia aplikacji (wymaga autoryzacji)
app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    payment_account: process.env.PAYMENT_ACCOUNT || null,
    payment_phone: process.env.PAYMENT_PHONE || null,
    sms_enabled: !!process.env.SMSAPI_TOKEN,
    password_requirements: PASSWORD_REQUIREMENTS_TEXT,
  });
});


// Honeypot — endpointy których normalny user nigdy nie powinien odpytywać
// UWAGA: nie dodawaj tu prawdziwych tras aplikacji (patrz lista routerów poniżej w pliku).
const HONEYPOT_PATHS = [
  '/api/admin/debug', '/api/admin/config', '/api/config/export',
  '/api/env', '/api/.env', '/api/users', '/api/admin/users',
  '/api/backup/download', '/api/db', '/api/database',
  '/api/phpinfo', '/api/wp-login', '/api/admin/login',
  '/api/pulapka', // cel przekierowania z nginx dla /.env, /.git, /wp-login.php itp.
  // typowe cele skanerów i botów (enumeracja kont, dokumentacja API, debug, zrzuty danych)
  '/api/admin', '/api/user', '/api/accounts', '/api/members', '/api/me',
  '/api/swagger', '/api/swagger.json', '/api/openapi.json', '/api/api-docs', '/api/docs', '/api/graphql',
  '/api/v1', '/api/v1/users', '/api/v1/admin', '/api/v2', '/api/v2/users',
  '/api/debug', '/api/internal', '/api/console', '/api/metrics', '/api/actuator', '/api/actuator/env',
  '/api/export', '/api/dump', '/api/download', '/api/files', '/api/upload', '/api/shell', '/api/cmd',
  '/api/auth/register', '/api/auth/signup', '/api/auth/admin', '/api/auth/token',
  '/api/auth/refresh', '/api/auth/roles', '/api/auth/users', '/api/auth/oauth',
];
const HONEYPOT_SET = new Set(HONEYPOT_PATHS);
const czyHoneypot = (p) => HONEYPOT_SET.has(p);

// Tarpit: honeypot odpowiada z opóźnieniem, żeby bot tracił czas i połączenia.
// HONEYPOT_TARPIT_MS (domyślnie 5000, 0 = wyłączony); jednocześnie wstrzymujemy
// maks. TARPIT_MAX żądań, powyżej — odpowiedź bez opóźnienia (ochrona własnych zasobów).
const TARPIT_MAX = 100;
let tarpitAktywne = 0;
async function tarpit() {
  const ms = process.env.HONEYPOT_TARPIT_MS === undefined ? 5000 : parseInt(process.env.HONEYPOT_TARPIT_MS, 10) || 0;
  if (ms <= 0 || tarpitAktywne >= TARPIT_MAX) return;
  tarpitAktywne++;
  try {
    // losowo 50–100% zadanego czasu, żeby bot nie dopasował timeoutu
    await new Promise(r => setTimeout(r, Math.round(ms * (0.5 + Math.random() * 0.5))));
  } finally {
    tarpitAktywne--;
  }
}

const HONEYPOT_HTML = `<!DOCTYPE html>
<html lang="pl">
<head><meta charset="UTF-8"><title>Dostęp zabroniony</title>
<style>
  body { font-family: sans-serif; background: #0f1117; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .box { text-align: center; padding: 40px; max-width: 500px; }
  .icon { font-size: 64px; margin-bottom: 20px; }
  h1 { color: #f56565; margin: 0 0 12px; font-size: 24px; }
  p { color: #a0aec0; line-height: 1.6; }
  .warn { background: #2d1515; border: 1px solid #f56565; border-radius: 8px; padding: 16px; margin-top: 20px; font-size: 14px; color: #fc8181; }
</style>
</head>
<body>
  <div class="box">
    <div class="icon">⛔</div>
    <h1>Dostęp zabroniony</h1>
    <p>Ta próba dostępu została zarejestrowana i zgłoszona administratorowi systemu.</p>
    <div class="warn">
      ⚠️ Twój adres IP oraz dane żądania zostały zapisane w logach bezpieczeństwa.
    </div>
  </div>
</body>
</html>`;

for (const path of HONEYPOT_PATHS) {
  app.all(path, async (req, res) => {
    const ip = getIP(req);
    // Dla /api/pulapka prawdziwą ścieżkę podaje nginx (X-Original-URI)
    const zasob = req.path === '/api/pulapka'
      ? cleanPath(req.headers['x-original-uri'] || req.path)
      : req.path;
    // Spróbuj odczytać zalogowanego usera z cookie lub nagłówka
    let login = null;
    try {
      const token = req.cookies?.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
      if (token) {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        login = decoded.login || null;
      }
    } catch { /* brak tokenu lub wygasły */ }

    await log({ ip, akcja: 'honeypot', zasob, sukces: false,
      szczegoly: `Dostęp do honeypot: ${req.method} ${zasob}${login ? ` (zalogowany: ${login})` : ''}` }).catch(() => {});

    // Trafienie w pułapkę jest jednoznaczne — blokujemy IP (alert wysyłamy poniżej, jeden mail)
    const zablokowano = await autoBlockIp({
      ip, login, zasob,
      powod: `Trafienie w honeypot: ${req.method} ${zasob}`,
      godziny: HONEYPOT_BLOCK_HOURS,
    }).catch(() => false);

    const { sendAdminAlert } = await import('./mailer.js');
    sendAdminAlert(login, ip, [
      { typ: 'honeypot', wartosc: `${req.method} ${zasob}` },
      ...(zablokowano ? [{ typ: 'Akcja', wartosc: `IP zablokowane na ${HONEYPOT_BLOCK_HOURS} h` }] : []),
    ], 'honeypot').catch(() => {});

    await tarpit();
    res.status(403).setHeader('Content-Type', 'text/html; charset=utf-8').send(HONEYPOT_HTML);
  });
}

app.get('/api/captcha/image', captchaImage);
app.use('/api/auth', authRouter);
app.use('/api/ucznowie', ucznowieRouter);
app.use('/api/uzytkownicy', uzytkownicyRouter);
app.use('/api/skladki', skladkiRouter);
app.use('/api/wplaty', wplatyRouter);
app.use('/api/wyplaty', wyplatyRouter);
app.use('/api/backup', backupGuard, backupRouter);
app.use('/api/logi', logiRouter);
app.use('/api/statystyki', statystykiRouter);
app.use('/api/raport', raportRouter);
app.use('/api/mailing', mailingRouter);
app.use('/api/push', mailingLimiter, pushRouter);
app.use('/api/powiadomienia', powiadomieniaRouter);

// Globalny error handler — łapie nieobsłużone wyjątki z async handlerów
app.use((err, req, res, next) => {
  // Błędy klienta z parsera żądania (za duże / niepoprawny JSON) to nie awaria serwera
  if (!res.headersSent && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({
      error: err.status === 413 ? 'Przesłane dane są za duże' : 'Nieprawidłowe żądanie',
    });
  }
  console.error('Unhandled error:', err.message, err.stack);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Wewnętrzny błąd serwera' });
});

// Walidacja wymaganych zmiennych środowiskowych
const REQUIRED_ENV = ['JWT_SECRET', 'DATABASE_URL', 'PEPPER', 'MFA_ENCRYPTION_KEY', 'APP_URL'];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`BŁĄD: Brak wymaganej zmiennej środowiskowej: ${key}`);
    process.exit(1);
  }
}
if (!process.env.DATA_ENCRYPTION_KEY) {
  console.warn('UWAGA: DATA_ENCRYPTION_KEY nie jest ustawiony — emaile i telefony będą zapisywane jawnym tekstem');
}

app.get('/api/health', (_, res) => res.json({ ok: true }));

// Endpoint sprawdzający blokadę IP — wywoływany przy starcie frontendu
app.get('/api/check-ip', async (req, res) => {
  const ip = getIP(req);
  try {
    const result = await db.query(
      `SELECT id FROM blokady WHERE typ='ip' AND wartosc=$1
       AND (zablokowany_do IS NULL OR zablokowany_do > NOW())`,
      [ip]
    );
    res.json({ blocked: result.rows.length > 0 });
  } catch {
    res.status(503).json({ blocked: false, error: 'Błąd serwera' });
  }
});

async function migrate() {
  // Advisory lock — zapobiega race condition przy wielu instancjach
  const client = await db.connect();
  try {
    await client.query('SELECT pg_advisory_lock(12345678)');
    // Dodaj brakujące kolumny jeśli nie istnieją (bezpieczne przy każdym starcie)
  const migrations = [
    `CREATE EXTENSION IF NOT EXISTS pg_stat_statements`,
    `ALTER TABLE ucznowie ADD COLUMN IF NOT EXISTS aktywny BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE skladki ADD COLUMN IF NOT EXISTS kolejnosc INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_wplaty_skladka_id ON wplaty(skladka_id)`,
    `CREATE INDEX IF NOT EXISTS idx_wplaty_uczen_id ON wplaty(uczen_id)`,
    `CREATE INDEX IF NOT EXISTS idx_wyplaty_skladka_id ON wyplaty(skladka_id)`,
    // skladka_id pokrywa już klucz główny (skladka_id, uczen_id); indeksy logi_* są niżej (init.sql)
    `DROP INDEX IF EXISTS idx_skladka_ucznowie_skladka`,
    `CREATE INDEX IF NOT EXISTS idx_skladka_ucznowie_uczen ON skladka_ucznowie(uczen_id)`,
    `DROP INDEX IF EXISTS idx_logi_created_at`,
    `DROP INDEX IF EXISTS idx_logi_uzytkownik`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS sessions_invalidated_at TIMESTAMPTZ`,
    // Zawsze aktualizuj constraint roli — bezpieczne bo DROP IF EXISTS
    `ALTER TABLE uzytkownicy DROP CONSTRAINT IF EXISTS uzytkownicy_rola_check`,
    `ALTER TABLE uzytkownicy ADD CONSTRAINT uzytkownicy_rola_check
       CHECK (rola IN ('admin', 'ksiegowy', 'podglad', 'podglad_pelny'))`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS imie VARCHAR(100)`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS nazwisko VARCHAR(100)`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS force_password_change BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS awaiting_password_reset BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS mfa_secret TEXT`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS mfa_backup_codes TEXT[]`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS mfa_wymuszone BOOLEAN NOT NULL DEFAULT FALSE`,
    `CREATE TABLE IF NOT EXISTS wyplaty_zalaczniki (
       id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
       wyplata_id UUID NOT NULL REFERENCES wyplaty(id) ON DELETE CASCADE,
       nazwa VARCHAR(500) NOT NULL,
       typ VARCHAR(100) NOT NULL,
       dane BYTEA NOT NULL,
       created_at TIMESTAMPTZ DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS wyplaty_zalaczniki_wyplata_idx ON wyplaty_zalaczniki (wyplata_id)`,
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
       id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
       uzytkownik_id UUID NOT NULL REFERENCES uzytkownicy(id) ON DELETE CASCADE,
       subscription JSONB NOT NULL,
       created_at TIMESTAMPTZ DEFAULT NOW()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS push_subscriptions_unique_endpoint
     ON push_subscriptions (uzytkownik_id, (subscription->>'endpoint'))`,
    `DROP INDEX IF EXISTS push_subscriptions_endpoint_idx`,
    `ALTER TABLE skladki DROP CONSTRAINT IF EXISTS skladki_status_check`,
    `ALTER TABLE skladki ADD CONSTRAINT skladki_status_check
       CHECK (status IN ('aktywna', 'zakonczona', 'wstrzymana', 'anulowana'))`,
    `CREATE TABLE IF NOT EXISTS uniewaznione_tokeny (
       jti UUID PRIMARY KEY,
       wygasa_o TIMESTAMPTZ NOT NULL
     )`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS sms_powiadomienia BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS pomijaj_hibp BOOLEAN NOT NULL DEFAULT FALSE`,
    `CREATE TABLE IF NOT EXISTS admin_powiadomienia (
       id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
       uzytkownik_id UUID NOT NULL REFERENCES uzytkownicy(id) ON DELETE CASCADE UNIQUE,
       login_fail BOOLEAN NOT NULL DEFAULT TRUE,
       login_blocked BOOLEAN NOT NULL DEFAULT TRUE,
       mfa_fail BOOLEAN NOT NULL DEFAULT TRUE,
       reset_hasla BOOLEAN NOT NULL DEFAULT TRUE,
       masowy_mailing BOOLEAN NOT NULL DEFAULT TRUE,
       restore_backup BOOLEAN NOT NULL DEFAULT TRUE,
       hibp_wyciekle BOOLEAN NOT NULL DEFAULT TRUE,
       updated_at TIMESTAMPTZ DEFAULT NOW()
     )`,
    `ALTER TABLE admin_powiadomienia ADD COLUMN IF NOT EXISTS captcha_fail BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE admin_powiadomienia ADD COLUMN IF NOT EXISTS raport_dzienny BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE admin_powiadomienia ADD COLUMN IF NOT EXISTS honeypot BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE admin_powiadomienia ADD COLUMN IF NOT EXISTS podejrzane_zapytania BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE admin_powiadomienia ADD COLUMN IF NOT EXISTS backup_nieautoryzowany BOOLEAN NOT NULL DEFAULT TRUE`,
    `ALTER TABLE admin_powiadomienia ADD COLUMN IF NOT EXISTS backup_blad BOOLEAN NOT NULL DEFAULT TRUE`,
    `CREATE TABLE IF NOT EXISTS hibp_logi (
       id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
       wycieklo BOOLEAN NOT NULL,
       created_at TIMESTAMPTZ DEFAULT NOW()
     )`,

    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS hibp_wycieklo BOOLEAN`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS haslo_slabe BOOLEAN`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS email_enc TEXT`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS email_hmac VARCHAR(64)`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS telefon_enc TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uzytkownicy_email_hmac_idx ON uzytkownicy (email_hmac) WHERE email_hmac IS NOT NULL`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS haslo_slabe_dismissed_at TIMESTAMPTZ`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS hibp_sprawdzono_at TIMESTAMPTZ`,
    `ALTER TABLE uzytkownicy ADD COLUMN IF NOT EXISTS hibp_dismissed_at TIMESTAMPTZ`,
    `ALTER TABLE wyplaty DROP COLUMN IF EXISTS zalacznik_nazwa`,
    `ALTER TABLE wyplaty DROP COLUMN IF EXISTS zalacznik_dane`,
    `ALTER TABLE wyplaty DROP COLUMN IF EXISTS zalacznik_typ`,

    `CREATE TABLE IF NOT EXISTS tokeny_reset (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      uzytkownik_id UUID NOT NULL REFERENCES uzytkownicy(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      wygasa_o TIMESTAMPTZ NOT NULL,
      wykorzystany BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS logi (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      uzytkownik_id UUID REFERENCES uzytkownicy(id) ON DELETE SET NULL,
      login_proba VARCHAR(100),
      ip VARCHAR(64),
      akcja VARCHAR(100) NOT NULL,
      zasob VARCHAR(200),
      szczegoly TEXT,
      sukces BOOLEAN NOT NULL DEFAULT TRUE
    )`,
    `CREATE INDEX IF NOT EXISTS logi_created_at_idx ON logi (created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS logi_uzytkownik_idx ON logi (uzytkownik_id)`,
    `CREATE INDEX IF NOT EXISTS logi_ip_idx ON logi (ip)`,
    // Odśwież widok wplaty_summary (dodaj kolumnę aktywny) — DROP+CREATE bo zmienia się struktura
    `DROP VIEW IF EXISTS wplaty_summary`,
    `CREATE VIEW wplaty_summary AS
     SELECT
       su.skladka_id,
       u.id AS uczen_id,
       u.imie,
       u.nazwisko,
       u.aktywny,
       s.kwota_na_osobe,
       COALESCE(SUM(w.kwota), 0) AS wplacono,
       s.kwota_na_osobe - COALESCE(SUM(w.kwota), 0) AS pozostalo
     FROM skladka_ucznowie su
     JOIN ucznowie u ON u.id = su.uczen_id
     JOIN skladki s ON s.id = su.skladka_id
     LEFT JOIN wplaty w ON w.skladka_id = su.skladka_id AND w.uczen_id = u.id
     GROUP BY su.skladka_id, u.id, u.imie, u.nazwisko, u.aktywny, s.kwota_na_osobe`,
    `CREATE TABLE IF NOT EXISTS blokady (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      typ VARCHAR(20) NOT NULL CHECK (typ IN ('login', 'ip')),
      wartosc VARCHAR(200) NOT NULL,
      powod TEXT,
      zablokowany_do TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (typ, wartosc)
    )`,
  ];
  for (const sql of migrations) {
    try {
      await client.query(sql);
    } catch (err) {
      console.error('Migracja blad:', err.message.split('\n')[0]);
    }
  }
  // Zaktualizuj konto ADMIN_LOGIN z ksiegowy na admin jeśli istnieje
  const adminLogin = process.env.ADMIN_LOGIN;
  if (adminLogin) {
    const updated = await client.query(
      "UPDATE uzytkownicy SET rola='admin' WHERE login=$1 AND rola='ksiegowy' RETURNING login",
      [adminLogin]
    );
    if (updated.rowCount > 0) {
      console.log(`Zaktualizowano role konta "${adminLogin}": ksiegowy -> admin`);
    }
  }
  console.log('Migracje zakonczone');

  await migrujDaneKontaktowe(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock(12345678)');
    client.release();
  }
}

// Przenosi dane ze starych, jawnych kolumn email/telefon do email_enc/telefon_enc
// i doszyfrowuje wartości zapisane jawnie, gdy pojawi się DATA_ENCRYPTION_KEY.
export async function migrujDaneKontaktowe(client) {
  const kolumny = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name='uzytkownicy' AND column_name IN ('email','telefon')`
  );
  const stare = kolumny.rows.map(r => r.column_name);
  if (stare.length === 2) {
    const rows = await client.query(
      `SELECT id, login, email, telefon, email_enc, telefon_enc FROM uzytkownicy
       WHERE email IS NOT NULL OR telefon IS NOT NULL`
    );
    for (const r of rows.rows) {
      try {
        // Nowsze wartości z kolumn _enc mają pierwszeństwo
        const email = r.email_enc ? null : r.email;
        const telefon = r.telefon_enc ? null : r.telefon;
        await client.query(
          `UPDATE uzytkownicy SET
             email_enc = COALESCE(email_enc, $1), email_hmac = COALESCE(email_hmac, $2),
             telefon_enc = COALESCE(telefon_enc, $3), email = NULL, telefon = NULL
           WHERE id=$4`,
          [encryptField(email), hmacField(email), encryptField(telefon), r.id]
        );
      } catch (err) {
        // np. zduplikowany email — zostaw dane, niech zdecyduje admin
        console.error(`Migracja danych kontaktowych "${r.login}":`, err.message.split('\n')[0]);
      }
    }
    if (rows.rows.length > 0) console.log(`Przeniesiono dane kontaktowe ${rows.rows.length} użytkowników`);
  }

  if (!process.env.DATA_ENCRYPTION_KEY) return;
  const jawne = await client.query(
    `SELECT id, email_enc, telefon_enc FROM uzytkownicy
     WHERE email_enc LIKE 'plain:%' OR telefon_enc LIKE 'plain:%'`
  );
  for (const r of jawne.rows) {
    const email = decryptField(r.email_enc);
    await client.query(
      `UPDATE uzytkownicy SET email_enc=$1, email_hmac=$2, telefon_enc=$3 WHERE id=$4`,
      [encryptField(email), hmacField(email), encryptField(decryptField(r.telefon_enc)), r.id]
    );
  }
  if (jawne.rows.length > 0) console.log(`Zaszyfrowano dane ${jawne.rows.length} użytkowników`);
}

async function waitForDb(retries = 10, delay = 2000) {
  for (let i = 1; i <= retries; i++) {
    try {
      await db.query('SELECT 1');
      console.log('Polaczenie z baza danych OK');
      return;
    } catch {
      console.log(`Czekam na baze danych... (${i}/${retries})`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw new Error('Nie mozna polaczyc sie z baza danych');
}

async function seedAdmin() {
  const login = process.env.ADMIN_LOGIN;
  const haslo = process.env.ADMIN_HASLO;
  if (!login || !haslo) {
    const ile = await db.query('SELECT COUNT(*) FROM uzytkownicy');
    if (parseInt(ile.rows[0].count) === 0) {
      console.warn('UWAGA: brak kont w bazie — ustaw ADMIN_LOGIN i ADMIN_HASLO w .env i uruchom ponownie');
    }
    return;
  }
  const existing = await db.query('SELECT id, rola FROM uzytkownicy WHERE login=$1', [login]);
  if (existing.rows.length > 0) {
    if (existing.rows[0].rola !== 'admin') {
      await db.query("UPDATE uzytkownicy SET rola='admin' WHERE login=$1", [login]);
      console.log('Zaktualizowano role konta ' + login + ' na admin');
    }
    return;
  }
  const haslo_hash = await hashHaslo(haslo);
  await db.query('INSERT INTO uzytkownicy (login, haslo_hash, rola) VALUES ($1,$2,$3)', [login, haslo_hash, 'admin']);
  console.log('Utworzono konto admin: ' + login);
}

// Ruch przyjmujemy dopiero po migracjach
try {
  await waitForDb();
  await migrate();
  await seedAdmin();
  app.listen(PORT, () => console.log(`Backend dziala na porcie ${PORT}`));
  // Cron: czyszczenie logów co 24h (i od razu przy starcie)
  setInterval(cleanOldLogs, 24 * 60 * 60 * 1000);
  await cleanOldLogs();
  // Cron: automatyczny backup o 5:00
  startScheduler();
} catch (err) {
  console.error('Blad inicjalizacji:', err.message);
  process.exit(1);
}
