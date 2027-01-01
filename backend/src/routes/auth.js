import { Router } from 'express';
import crypto from 'crypto';
import { log, getIP, isBlocked, checkFailedLogins, wymagaCaptchy } from '../logger.js';
import { sendAdminAlert } from '../mailer.js';
import jwt from 'jsonwebtoken';
import { generateSecret, generateURI } from 'otplib';
import qrcode from 'qrcode';
import db from '../db.js';
import {
  hashHaslo, verifyHaslo, generateResetToken, hashResetToken, verifyTotpCode,
  encryptMfaSecret, decryptMfaSecret, hashBackupCode, verifyBackupCode,
} from '../crypto.js';
import { sprawdzHIBP, sprawdzHasloHIBP } from '../hibp.js';
import { hmacField } from '../fieldCrypto.js';
import { walidujSilnoscHasla, PASSWORD_REQUIREMENTS_TEXT } from '../passwordPolicy.js';
import { verifyCaptcha } from '../captcha.js';
import { sendResetEmail } from '../mailer.js';
import { requireAuth, STEP_UP_MINUTES } from '../middleware/auth.js';
import { resetLimiter } from '../limiters.js';

const router = Router();

function isMobile(req) {
  const ua = (req.headers['user-agent'] || '').toLowerCase();
  return /android|iphone|ipad|ipod|mobile|phone/.test(ua);
}

// Ciasteczka sesji są 'secure' tylko gdy aplikacja stoi pod https (APP_URL); przy http (np. test w LAN)
// przeglądarka inaczej w ogóle nie zapisałaby sesji.
const CIASTKO_SECURE = (process.env.APP_URL || '').startsWith('https://');

function jwtExpiry(req) {
  // Mobile: 30 dni — nie wylogowuje użytkowników na telefonie
  // Desktop: 1 godzina
  return isMobile(req) ? '30d' : '1h';
}

function wystawSesje(req, res, user, mfaSetupRequired = false) {
  const expiry = jwtExpiry(req);
  const token = jwt.sign(
    { id: user.id, login: user.login, rola: user.rola, uczen_id: user.uczen_id, mfaSetupRequired },
    process.env.JWT_SECRET,
    { expiresIn: expiry, jwtid: crypto.randomUUID() }
  );
  res.cookie('token', token, {
    httpOnly: true,      // niedostępny przez JavaScript
    secure: CIASTKO_SECURE, // tylko HTTPS (gdy APP_URL zaczyna się od https://)
    sameSite: 'strict',  // CSRF protection
    maxAge: expiry === '30d' ? 30 * 24 * 60 * 60 * 1000 : 60 * 60 * 1000,
    path: '/',
  });
  return token;
}

// Kolejkuje próby uwierzytelnienia jednego konta — równoległe żądania nie ominą progu blokady
const kolejki = new Map();
async function poKolei(klucz, fn) {
  const poprzednia = kolejki.get(klucz) ?? Promise.resolve();
  const biezaca = poprzednia.then(fn, fn);
  const ogon = biezaca.catch(() => {});
  kolejki.set(klucz, ogon);
  try {
    return await biezaca;
  } finally {
    if (kolejki.get(klucz) === ogon) kolejki.delete(klucz);
  }
}

// Nieudana próba: log + ewentualna blokada + alert
async function nieudanaProba({ user = null, klucz, ip, szczegoly }) {
  await log({ uzytkownik_id: user?.id, login_proba: klucz, ip, akcja: 'login_fail', sukces: false, szczegoly });
  const nowe = await checkFailedLogins(klucz, ip);
  if (nowe.length > 0) await sendAdminAlert(klucz, ip, nowe, 'login_blocked');
}

// Kod TOTP albo jednorazowy kod zapasowy (zużywany atomowo)
async function sprawdzKodMfa(user, kod) {
  const tekst = String(kod).trim();
  if (verifyTotpCode(decryptMfaSecret(user.mfa_secret), tekst)) return true;
  for (const hash of user.mfa_backup_codes || []) {
    if (await verifyBackupCode(tekst.toUpperCase(), hash)) {
      const r = await db.query(
        `UPDATE uzytkownicy SET mfa_backup_codes = array_remove(mfa_backup_codes, $1)
         WHERE id=$2 AND $1 = ANY(mfa_backup_codes)`,
        [hash, user.id]
      );
      return r.rowCount > 0;
    }
  }
  return false;
}

// Hash do porównania, gdy konto nie istnieje — wyrównuje czas odpowiedzi
let pustyHash = null;
async function udawajWeryfikacje(haslo) {
  pustyHash ??= hashHaslo(crypto.randomBytes(16).toString('hex'));
  await verifyHaslo(haslo, await pustyHash);
}

// ── Ponowne potwierdzenie tożsamości (step-up) ────────────────────────────────
// Zwraca { mfa_required: true }, gdy konto ma MFA, a kod nie został podany.
router.post('/potwierdz', requireAuth, (req, res) => poKolei(req.user.login, async () => {
  const { haslo, mfa_kod } = req.body || {};
  const ip = getIP(req);
  try {
    if (!haslo || typeof haslo !== 'string') {
      return res.status(400).json({ error: 'Podaj hasło' });
    }
    const ur = await db.query('SELECT * FROM uzytkownicy WHERE id=$1', [req.user.id]);
    const user = ur.rows[0];
    if (!user) return res.status(401).json({ error: 'Konto nie istnieje' });

    const blokady = await isBlocked(user.login, ip);
    if (blokady.length > 0) {
      return res.status(403).json({ blocked: true, error: 'Konto lub adres IP jest zablokowany' });
    }

    // Błędy liczą się jak nieudane logowania (te same progi i blokady)
    const fail = (szczegoly) => nieudanaProba({ user, klucz: user.login, ip, szczegoly });

    if (!await verifyHaslo(haslo, user.haslo_hash)) {
      await fail('Złe hasło (potwierdzenie tożsamości)');
      return res.status(400).json({ error: 'Nieprawidłowe hasło' });
    }
    if (user.mfa_enabled) {
      if (!mfa_kod) return res.status(200).json({ mfa_required: true });
      if (!await sprawdzKodMfa(user, mfa_kod)) {
        await fail('Zły kod MFA (potwierdzenie tożsamości)');
        return res.status(400).json({ error: 'Nieprawidłowy kod MFA', mfa_required: true });
      }
    }

    const token = jwt.sign({ id: user.id, purpose: 'step-up' }, process.env.JWT_SECRET, { expiresIn: `${STEP_UP_MINUTES}m` });
    res.cookie('step_up', token, {
      httpOnly: true, secure: CIASTKO_SECURE, sameSite: 'strict',
      maxAge: STEP_UP_MINUTES * 60 * 1000, path: '/api',
    });
    await log({ uzytkownik_id: user.id, login_proba: user.login, ip, akcja: 'step_up_ok', sukces: true,
      szczegoly: 'Potwierdzenie tożsamości przed wrażliwą akcją' });
    res.json({ ok: true, wazne_minut: STEP_UP_MINUTES });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
}));

// ── Logowanie ─────────────────────────────────────────────────────────────────
router.post('/login', async (req, res) => {
  const { login, haslo, mfa_kod } = req.body || {};
  if (typeof login !== 'string' || typeof haslo !== 'string' || !login || !haslo) {
    return res.status(400).json({ error: 'Login i hasło są wymagane' });
  }
  try {
    const result = await db.query(
      `SELECT * FROM uzytkownicy WHERE login = $1 OR (email_hmac = $2 AND email_hmac IS NOT NULL)
       ORDER BY (login = $1) DESC LIMIT 1`,
      [login, hmacField(login)]
    );
    // Próby liczymy na konto, nie na wpisany tekst — email w innej pisowni to ten sam licznik
    const klucz = (result.rows[0]?.login ?? login.trim().toLowerCase()).slice(0, 100);
    await poKolei(klucz, () => zaloguj(req, res, { userId: result.rows[0]?.id, klucz, login, haslo, mfa_kod }));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: 'Błąd serwera' });
  }
});

async function zaloguj(req, res, { userId, klucz, login, haslo, mfa_kod }) {
    const ip = getIP(req);
    const blokady = await isBlocked(klucz, ip);
    if (blokady.length > 0) {
      await log({ login_proba: klucz, ip, akcja: 'login_blocked', sukces: false, szczegoly: 'Zablokowany' });
      return res.status(429).json({ error: 'Konto lub adres IP jest zablokowany. Spróbuj ponownie za godzinę.' });
    }

    // Po kilku nieudanych próbach (dla loginu lub IP) logowanie wymaga CAPTCHA.
    // Błędna CAPTCHA nie jest liczona jako nieudane logowanie.
    if (await wymagaCaptchy(klucz, ip)) {
      const { captcha_token, captcha_answer } = req.body || {};
      if (!verifyCaptcha(captcha_token, captcha_answer)) {
        return res.status(428).json({ captcha_required: true, error: 'Rozwiąż zadanie CAPTCHA, aby kontynuować' });
      }
    }

    // Świeży odczyt — w kolejce poprzednie żądanie mogło zużyć kod zapasowy
    const user = userId ? (await db.query('SELECT * FROM uzytkownicy WHERE id=$1', [userId])).rows[0] : null;
    if (!user) {
      await udawajWeryfikacje(haslo);
      await nieudanaProba({ klucz, ip, szczegoly: 'Nieznany login' });
      return res.status(401).json({ error: 'Nieprawidłowy login lub hasło' });
    }

    if (!await verifyHaslo(haslo, user.haslo_hash)) {
      await nieudanaProba({ user, klucz, ip, szczegoly: 'Złe hasło' });
      return res.status(401).json({ error: 'Nieprawidłowy login lub hasło' });
    }

    // Czeka na reset hasła przez link — informujemy dopiero po poprawnym haśle
    // (inaczej dowolna osoba mogłaby sprawdzić, że konto istnieje i jest w trybie resetu)
    if (user.awaiting_password_reset) {
      return res.status(403).json({ awaiting_reset: true, error: 'Zmiana hasła możliwa tylko przez link wysłany na email.' });
    }

    if (user.mfa_enabled) {
      if (!mfa_kod) return res.status(200).json({ mfa_required: true });
      if (!await sprawdzKodMfa(user, mfa_kod)) {
        await nieudanaProba({ user, klucz, ip, szczegoly: 'Zły kod MFA' });
        return res.status(401).json({ error: 'Nieprawidłowy kod MFA' });
      }
    }

    // Wymuszona zmiana hasla
    if (user.force_password_change) {
      // Sesji jeszcze nie ma — krótki token pozwala wyłącznie ustawić nowe hasło
      const zmiana_token = jwt.sign({ id: user.id, purpose: 'zmiana-hasla' }, process.env.JWT_SECRET, { expiresIn: '10m' });
      return res.status(200).json({ password_change_required: true, zmiana_token });
    }

    // MFA wymuszone ale nie skonfigurowane
    const mfaSetupRequired = user.mfa_wymuszone && !user.mfa_enabled;

    // Log udanego logowania
    await log({ uzytkownik_id: user.id, login_proba: klucz, ip, akcja: 'login_ok', sukces: true });

    // Sprawdź siłę hasła w tle i zapisz wynik
    const slabe = walidujSilnoscHasla(haslo).length > 0;
    if (slabe !== (user.haslo_slabe === true)) {
      db.query('UPDATE uzytkownicy SET haslo_slabe=$1 WHERE id=$2', [slabe, user.id]).catch(() => {});
    }
    if (slabe) {
      log({ uzytkownik_id: user.id, ip, akcja: 'slabe_haslo', sukces: false,
        szczegoly: `Użytkownik "${login}" loguje się ze słabym hasłem (nie spełnia wymagań)` }).catch(() => {});
    }

    // Pierwsze logowanie po założeniu konta — sprawdź HIBP w tle (nie blokuje odpowiedzi)
    if (!user.pomijaj_hibp && user.hibp_sprawdzono_at === null) {
      sprawdzHIBP(haslo).then(wynik => {
        if (wynik !== null) {
          db.query(
            'UPDATE uzytkownicy SET hibp_wycieklo=$1, hibp_sprawdzono_at=NOW() WHERE id=$2',
            [wynik.wyciekło, user.id]
          ).catch(() => {});
          if (wynik.wyciekło) {
            log({ uzytkownik_id: user.id, ip, akcja: 'hibp_wyciekle_haslo', sukces: false,
              szczegoly: `Hasło użytkownika "${login}" figuruje w bazach wyciekłych haseł` }).catch(() => {});
          }
        }
      }).catch(() => {});
    }

    // Loguj jeśli hasło oznaczone jako wyciekłe — niezależnie od flagi pomijaj_hibp
    if (user.hibp_wycieklo === true) {
      await log({ uzytkownik_id: user.id, ip, akcja: 'hibp_wyciekle_haslo', sukces: false,
        szczegoly: `Użytkownik "${login}" loguje się z wyciekłym hasłem${user.pomijaj_hibp ? ' (HIBP pominięte)' : ''}` });
      sendAdminAlert(login, ip, [{ typ: 'hibp_wyciekle', wartosc: `${login} loguje się z wyciekłym hasłem` }], 'hibp_wyciekle').catch(() => {});
    }

    const token = wystawSesje(req, res, user, mfaSetupRequired);
    res.json({
      token, // zostawiamy dla kompatybilności — frontend może używać cookie lub nagłówka
      user: { id: user.id, login: user.login, rola: user.rola, uczen_id: user.uczen_id, mfaSetupRequired },
    });
}

// ── Zmiana hasła ──────────────────────────────────────────────────────────────
router.post('/zmien-haslo', requireAuth, (req, res) => poKolei(req.user.login, async () => {
  const { stare_haslo, nowe_haslo } = req.body || {};
  if (typeof stare_haslo !== 'string' || typeof nowe_haslo !== 'string' || !stare_haslo || !nowe_haslo) {
    return res.status(400).json({ error: 'Brakuje danych' });
  }
  const ip = getIP(req);

  try {
    if ((await isBlocked(req.user.login, ip)).length > 0) {
      return res.status(403).json({ blocked: true, error: 'Konto lub adres IP jest zablokowany' });
    }
    const result = await db.query('SELECT * FROM uzytkownicy WHERE id=$1', [req.user.id]);
    const user = result.rows[0];
    if (!await verifyHaslo(stare_haslo, user.haslo_hash)) {
      await nieudanaProba({ user, klucz: user.login, ip, szczegoly: 'Złe hasło (zmiana hasła)' });
      return res.status(400).json({ error: 'Nieprawidłowe stare hasło' });
    }
    const silnoscBledow = walidujSilnoscHasla(nowe_haslo);
    if (silnoscBledow.length > 0) {
      return res.status(400).json({ error: `Hasło nie spełnia wymagań: ${silnoscBledow.join(', ')}. Wymagania: ${PASSWORD_REQUIREMENTS_TEXT}` });
    }

    // Sprawdź HIBP przed zmianą — zablokuj jeśli wyciekłe (chyba że pomijaj_hibp)
    const { blad: hibpBlokada1, wynik: hibpW1 } = await sprawdzHasloHIBP(nowe_haslo, user.pomijaj_hibp);
    if (hibpBlokada1) return res.status(400).json({ error: hibpBlokada1 });

    const haslo_hash = await hashHaslo(nowe_haslo);
    await db.query(
      `UPDATE uzytkownicy SET haslo_hash=$1, hibp_wycieklo=$2, hibp_sprawdzono_at=NOW(), hibp_dismissed_at=NULL, haslo_slabe=FALSE,
        sessions_invalidated_at=date_trunc('second', NOW()) WHERE id=$3`,
      [haslo_hash, hibpW1?.wyciekło ?? null, user.id]
    );
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'zmiana_hasla', sukces: true });
    // Pozostałe sesje właśnie wygasły — bieżąca dostaje nowy token
    res.json({ ok: true, token: wystawSesje(req, res, user) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
}));

// ── Reset hasła — wyślij email ────────────────────────────────────────────────
router.post('/reset-hasla/wyslij', resetLimiter, async (req, res) => {
  const { captcha_token, captcha_answer } = req.body || {};
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const ip = getIP(req);

  // Weryfikacja CAPTCHA z logowaniem
  if (!verifyCaptcha(captcha_token, captcha_answer)) {
    await log({ ip, akcja: 'captcha_fail', zasob: '/reset-hasla/wyslij', sukces: false,
      szczegoly: `Błędna CAPTCHA przy próbie resetu hasła${email ? ' dla: ' + email : ''}` }).catch(() => {});
    sendAdminAlert(email || 'nieznany', ip, [{
      typ: 'captcha_fail',
      wartosc: `Błędna CAPTCHA przy próbie resetu hasła${email ? ' dla: ' + email : ''}`,
    }], 'captcha_fail').catch(() => {});
    return res.status(400).json({ error: 'Nieprawidłowa odpowiedź CAPTCHA — odśwież i spróbuj ponownie' });
  }
  if (!email) return res.status(400).json({ error: 'Email jest wymagany' });

  try {
    const result = await db.query('SELECT * FROM uzytkownicy WHERE email_hmac=$1', [hmacField(email)]);
    // Zawsze 200 i bez czekania na wysyłkę — ani treść, ani czas odpowiedzi
    // (ani awaria SMTP) nie zdradzają, czy email istnieje
    res.json({ ok: true });
    if (!result.rows[0]) return;

    const user = result.rows[0];
    const { raw, hash } = generateResetToken();

    await db.query(
      'INSERT INTO tokeny_reset (uzytkownik_id, token_hash, wygasa_o) VALUES ($1,$2,NOW()+INTERVAL\'1 hour\')',
      [user.id, hash]
    );

    await sendResetEmail(email, raw);

    // Alert admina o wysłaniu linku resetu
    await log({ ip, akcja: 'reset_hasla_wyslano', zasob: '/reset-hasla/wyslij', sukces: true,
      szczegoly: `Wysłano link resetu hasła na adres: ${email}` }).catch(() => {});

    await sendAdminAlert(email, ip, [{
      typ: 'reset_hasla',
      wartosc: `Wysłano link resetu hasła na adres: ${email}`,
    }], 'reset_hasla');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: 'Błąd serwera' });
  }
});

// ── Reset hasła — ustaw nowe ──────────────────────────────────────────────────
router.post('/reset-hasla/ustaw', async (req, res) => {
  const { token, nowe_haslo } = req.body || {};
  if (typeof token !== 'string' || typeof nowe_haslo !== 'string') return res.status(400).json({ error: 'Brakuje danych' });

  try {
    const hash = hashResetToken(token);
    const result = await db.query(
      'SELECT * FROM tokeny_reset WHERE token_hash=$1 AND wykorzystany=FALSE AND wygasa_o>NOW()',
      [hash]
    );
    if (!result.rows[0]) return res.status(400).json({ error: 'Token nieważny lub wygasły' });

    const tokenRow = result.rows[0];

    // Pobierz pomijaj_hibp dla użytkownika
    const userHibp = await db.query('SELECT pomijaj_hibp FROM uzytkownicy WHERE id=$1', [tokenRow.uzytkownik_id]);

  // Sprawdź siłę hasła
  const silnoscBledow = walidujSilnoscHasla(nowe_haslo);
  if (silnoscBledow.length > 0) {
    return res.status(400).json({ error: `Hasło nie spełnia wymagań: ${silnoscBledow.join(', ')}. Wymagania: ${PASSWORD_REQUIREMENTS_TEXT}` });
  }

    const { blad: hibpBlokada2, wynik: hibpW2 } = await sprawdzHasloHIBP(nowe_haslo, userHibp.rows[0]?.pomijaj_hibp);
    if (hibpBlokada2) return res.status(400).json({ error: hibpBlokada2 });

    const haslo_hash = await hashHaslo(nowe_haslo);
    // Atomowe zużycie tokenu — z dwóch równoległych żądań wygra jedno
    const zuzyty = await db.query(
      'UPDATE tokeny_reset SET wykorzystany=TRUE WHERE id=$1 AND wykorzystany=FALSE AND wygasa_o>NOW()',
      [tokenRow.id]
    );
    if (zuzyty.rowCount === 0) return res.status(400).json({ error: 'Token nieważny lub wygasły' });
    await db.query(
      `UPDATE uzytkownicy SET haslo_hash=$1, awaiting_password_reset=FALSE, force_password_change=FALSE, sessions_invalidated_at=date_trunc('second', NOW()), hibp_wycieklo=$2, hibp_sprawdzono_at=NOW(), hibp_dismissed_at=NULL, haslo_slabe=FALSE WHERE id=$3`,
      [haslo_hash, hibpW2?.wyciekło ?? null, tokenRow.uzytkownik_id]
    );
    await db.query('UPDATE tokeny_reset SET wykorzystany=TRUE WHERE uzytkownik_id=$1', [tokenRow.uzytkownik_id]);
    await log({ uzytkownik_id: tokenRow.uzytkownik_id, ip: getIP(req), akcja: 'reset_hasla_ustaw', sukces: true,
      szczegoly: 'Hasło ustawione przez link resetu, sesje zakończone' });

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// ── MFA: generuj secret i QR ──────────────────────────────────────────────────
router.post('/mfa/setup', requireAuth, async (req, res) => {
  try {
    const userRow = await db.query('SELECT login, mfa_enabled FROM uzytkownicy WHERE id=$1', [req.user.id]);
    const login = userRow.rows[0]?.login || 'uzytkownik';
    // Nadpisanie działającego sekretu odcięłoby użytkownika od jego aplikacji MFA
    if (userRow.rows[0]?.mfa_enabled) {
      return res.status(400).json({ error: 'MFA jest już włączone — najpierw je wyłącz' });
    }
    const secret = generateSecret();
    const otpauth = generateURI({ secret, label: login, issuer: 'Klasowy Ksiegowy' });
    const qrDataUrl = await qrcode.toDataURL(otpauth);

    // Zapisz zaszyfrowany secret (aktywacja dopiero po weryfikacji)
    const encrypted = encryptMfaSecret(secret);
    await db.query('UPDATE uzytkownicy SET mfa_secret=$1 WHERE id=$2 AND mfa_enabled=FALSE', [encrypted, req.user.id]);

    res.json({ qr: qrDataUrl, secret });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// ── MFA: aktywuj (weryfikuj kod z aplikacji) ──────────────────────────────────
router.post('/mfa/aktywuj', requireAuth, async (req, res) => {
  const { kod } = req.body;
  if (!kod) return res.status(400).json({ error: 'Brakuje kodu' });

  try {
    const userRow = await db.query('SELECT mfa_secret, mfa_enabled FROM uzytkownicy WHERE id=$1', [req.user.id]);
    const user = userRow.rows[0];
    if (user?.mfa_enabled) return res.status(400).json({ error: 'MFA jest już włączone' });
    if (!user?.mfa_secret) return res.status(400).json({ error: 'Najpierw wygeneruj QR kod' });

    const secret = decryptMfaSecret(user.mfa_secret);
    const valid = verifyTotpCode(secret, kod);
    if (!valid) return res.status(400).json({ error: 'Nieprawidłowy kod — spróbuj ponownie' });

    // Generuj 8 backup codes
    const rawCodes = Array.from({ length: 8 }, () =>
      crypto.randomBytes(4).toString('hex').toUpperCase()
    );
    const hashedCodes = await Promise.all(rawCodes.map(hashBackupCode));

    await db.query(
      'UPDATE uzytkownicy SET mfa_enabled=TRUE, mfa_backup_codes=$1 WHERE id=$2',
      [hashedCodes, req.user.id]
    );
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'mfa_wlaczone', sukces: true });
    res.json({ ok: true, backup_codes: rawCodes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// ── MFA: wyłącz ───────────────────────────────────────────────────────────────
router.post('/mfa/wylacz', requireAuth, (req, res) => poKolei(req.user.login, async () => {
  const { haslo } = req.body || {};
  const ip = getIP(req);
  if (typeof haslo !== 'string' || !haslo) return res.status(400).json({ error: 'Podaj hasło aby wyłączyć MFA' });

  try {
    const result = await db.query('SELECT * FROM uzytkownicy WHERE id=$1', [req.user.id]);
    const user = result.rows[0];

    if (user.mfa_wymuszone) {
      return res.status(403).json({ error: 'MFA jest wymuszone przez księgowego' });
    }

    if ((await isBlocked(user.login, ip)).length > 0) {
      return res.status(403).json({ blocked: true, error: 'Konto lub adres IP jest zablokowany' });
    }
    if (!await verifyHaslo(haslo, user.haslo_hash)) {
      await nieudanaProba({ user, klucz: user.login, ip, szczegoly: 'Złe hasło (wyłączanie MFA)' });
      return res.status(400).json({ error: 'Nieprawidłowe hasło' });
    }

    await db.query(
      'UPDATE uzytkownicy SET mfa_enabled=FALSE, mfa_secret=NULL, mfa_backup_codes=NULL WHERE id=$1',
      [req.user.id]
    );
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'mfa_wylaczone', sukces: true });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
}));

// ── MFA: status ───────────────────────────────────────────────────────────────
router.get('/mfa/status', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT mfa_enabled, mfa_wymuszone, array_length(mfa_backup_codes,1) AS backup_codes_count FROM uzytkownicy WHERE id=$1',
      [req.user.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// ── Wymuszona zmiana hasła — token zmiany wydaje /login po poprawnym haśle (i MFA) ──
router.post('/wymuszona-zmiana-hasla', async (req, res) => {
  const { nowe_haslo, zmiana_token } = req.body || {};
  if (typeof nowe_haslo !== 'string' || !nowe_haslo) return res.status(400).json({ error: 'Brakuje nowego hasła' });
  let user_id;
  try {
    const d = jwt.verify(zmiana_token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (d.purpose !== 'zmiana-hasla') throw new Error('zły typ tokenu');
    user_id = d.id;
  } catch {
    return res.status(401).json({ error: 'Czas na zmianę hasła minął — zaloguj się ponownie' });
  }

  try {
    const result = await db.query(
      'SELECT id, force_password_change, pomijaj_hibp FROM uzytkownicy WHERE id=$1',
      [user_id]
    );
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'Nie znaleziono uzytkownika' });
    if (!user.force_password_change) return res.status(400).json({ error: 'Zmiana hasla nie jest wymagana' });


  // Sprawdź siłę hasła
  const silnoscBledow = walidujSilnoscHasla(nowe_haslo);
  if (silnoscBledow.length > 0) {
    return res.status(400).json({ error: `Hasło nie spełnia wymagań: ${silnoscBledow.join(', ')}. Wymagania: ${PASSWORD_REQUIREMENTS_TEXT}` });
  }

    const { blad: hibpBlokada3, wynik: hibpWynikW } = await sprawdzHasloHIBP(nowe_haslo, user.pomijaj_hibp);
    if (hibpBlokada3) return res.status(400).json({ error: hibpBlokada3 });

    const haslo_hash = await hashHaslo(nowe_haslo);
    await db.query(
      `UPDATE uzytkownicy SET haslo_hash=$1, force_password_change=FALSE,
        hibp_wycieklo=$2, hibp_sprawdzono_at=NOW(), hibp_dismissed_at=NULL, haslo_slabe=FALSE,
        sessions_invalidated_at=date_trunc('second', NOW()) WHERE id=$3`,
      [haslo_hash, hibpWynikW?.wyciekło ?? null, user_id]
    );
    await log({ uzytkownik_id: user_id, ip: getIP(req), akcja: 'wymuszona_zmiana_hasla', sukces: true });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Blad serwera' });
  }
});


// GET /auth/hibp-status — stan HIBP dla zalogowanego usera
router.get('/hibp-status', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT hibp_wycieklo, hibp_sprawdzono_at, hibp_dismissed_at FROM uzytkownicy WHERE id=$1',
      [req.user.id]
    );
    const u = result.rows[0];
    if (!u) return res.json({ show: false });

    // Pokaż kafelek jeśli:
    // 1. hibp_wycieklo = true
    // 2. user nie zamknął ALBO zamknął >5 dni temu
    const dismissed = u.hibp_dismissed_at ? new Date(u.hibp_dismissed_at) : null;
    const piecDniTemu = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const show = u.hibp_wycieklo === true && (!dismissed || dismissed < piecDniTemu);

    res.json({ show, sprawdzono_at: u.hibp_sprawdzono_at });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /auth/hibp-dismiss — user zamyka kafelek
router.post('/hibp-dismiss', requireAuth, async (req, res) => {
  try {
    await db.query(
      'UPDATE uzytkownicy SET hibp_dismissed_at = NOW() WHERE id=$1',
      [req.user.id]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /auth/logout — unieważnij token i wyczyść ciasteczka
router.post('/logout', async (req, res) => {
  const header = req.headers.authorization;
  const tokeny = [req.cookies?.token, header?.startsWith('Bearer ') ? header.slice(7) : null].filter(Boolean);
  for (const t of tokeny) {
    try {
      const d = jwt.verify(t, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      if (d.jti) {
        await db.query(
          'INSERT INTO uniewaznione_tokeny (jti, wygasa_o) VALUES ($1, to_timestamp($2)) ON CONFLICT DO NOTHING',
          [d.jti, d.exp]
        );
      }
    } catch { /* token nieważny lub wygasły — nie ma czego unieważniać */ }
  }
  res.clearCookie('step_up', { httpOnly: true, secure: CIASTKO_SECURE, sameSite: 'strict', path: '/api' });
  res.clearCookie('token', { httpOnly: true, secure: CIASTKO_SECURE, sameSite: 'strict', path: '/' });
  res.json({ ok: true });
});

// GET /auth/haslo-slabe-status — czy hasło nie spełnia wymagań
router.get('/haslo-slabe-status', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT haslo_slabe, haslo_slabe_dismissed_at FROM uzytkownicy WHERE id=$1',
      [req.user.id]
    );
    const u = result.rows[0];
    if (!u) return res.json({ show: false });
    const dismissed = u.haslo_slabe_dismissed_at ? new Date(u.haslo_slabe_dismissed_at) : null;
    const piecDniTemu = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const show = u.haslo_slabe === true && (!dismissed || dismissed < piecDniTemu);
    res.json({ show });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /auth/haslo-slabe-dismiss — zamknij baner
router.post('/haslo-slabe-dismiss', requireAuth, async (req, res) => {
  try {
    await db.query('UPDATE uzytkownicy SET haslo_slabe_dismissed_at=NOW() WHERE id=$1', [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

export default router;
