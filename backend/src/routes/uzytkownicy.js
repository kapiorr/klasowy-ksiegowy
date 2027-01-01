import { Router } from 'express';
import db from '../db.js';
import { hashHaslo } from '../crypto.js';
import { walidujHasloHIBP } from '../hibp.js';
import { encryptField, decryptField, hmacField } from '../fieldCrypto.js';
import { walidujSilnoscHasla, PASSWORD_REQUIREMENTS_TEXT } from '../passwordPolicy.js';
import { requireAuth, requireKsiegowy, requireAdmin, requireStepUp, hasStepUp } from '../middleware/auth.js';
import { jsonImport } from '../bodyParsers.js';
import { log, getIP } from '../logger.js';
import { csvRow, parseCsvLine } from '../csv.js';
import { sendWelcome } from '../mailer.js';
import crypto from 'crypto';

const router = Router();

function decryptUser(u) {
  if (!u) return u;
  const { email_enc, telefon_enc, email_hmac: _hmac, ...reszta } = u; // szyfrogramy zostają na serwerze
  return { ...reszta, email: decryptField(email_enc), telefon: decryptField(telefon_enc) };
}




function formatTelefon(tel) {
  if (!tel) return null;
  let digits = tel.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('48')) digits = digits.slice(2); // prefiks +48
  if (!digits) return null;
  // Format: xxx xxx xxx (9 cyfr)
  const fmt = digits.slice(0, 9).replace(/(\d{3})(\d{3})(\d{0,3})/, '$1 $2 $3').trim();
  return fmt;
}

function walidujEmail(email) {
  if (!email) return null;
  if (String(email).length > 254) return 'Nieprawidłowy format adresu email'; // limit RFC — chroni regex przed ReDoS
  const re = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/; // kropka rozdziela człony — brak nakładania się, więc brak ReDoS
  return re.test(email) ? null : 'Nieprawidłowy format adresu email';
}

function walidujTelefon(tel) {
  if (!tel) return null;
  // Dozwolone: cyfry, spacje, +, -, (, )
  const re = /^[0-9\s+\-()]{7,20}$/;
  return re.test(tel) ? null : 'Nieprawidłowy format numeru telefonu (cyfry, spacje, +, -, nawiasy)';
}

function odmowaStepUp(res) {
  res.locals.oczekiwanaOdmowa = true;
  return res.status(403).json({ error: 'Ta akcja wymaga ponownego potwierdzenia tożsamości', step_up_required: true });
}

// GET /uzytkownicy
router.get('/', requireKsiegowy, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT u.id, u.login, u.imie, u.nazwisko, u.rola, u.uczen_id, u.email_enc, u.email_hmac, u.telefon_enc,
              u.mfa_enabled, u.mfa_wymuszone, u.force_password_change, u.sms_powiadomienia, u.pomijaj_hibp,
              uc.imie AS uczen_imie, uc.nazwisko AS uczen_nazwisko
       FROM uzytkownicy u
       LEFT JOIN ucznowie uc ON uc.id = u.uczen_id
       ORDER BY u.created_at`
    );
    res.json(result.rows.map(decryptUser));
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /uzytkownicy
router.post('/', requireAdmin, async (req, res) => {
  const { login, haslo, rola, uczen_id, email, imie, nazwisko } = req.body;
  if (!login || !haslo || !rola) return res.status(400).json({ error: 'Brakuje danych' });
  const DOZWOLONE_ROLE = ['admin', 'ksiegowy', 'podglad_pelny', 'podglad'];
  if (!DOZWOLONE_ROLE.includes(rola)) return res.status(400).json({ error: `Niedozwolona rola: "${rola}". Dozwolone: ${DOZWOLONE_ROLE.join(', ')}` });

  try {
    // Tworzenie konta admina wymaga świeżego potwierdzenia tożsamości
    if ((rola === 'admin' || rola === 'ksiegowy') && !hasStepUp(req)) return odmowaStepUp(res);
    if (rola === 'podglad' && !uczen_id) {
      return res.status(400).json({ error: 'Rola "Podgląd" wymaga przypisania ucznia' });
    }

    const silnoscBledow = walidujSilnoscHasla(haslo);
  if (silnoscBledow.length > 0) {
    return res.status(400).json({ error: `Hasło nie spełnia wymagań: ${silnoscBledow.join(', ')}. Wymagania: ${PASSWORD_REQUIREMENTS_TEXT}` });
  }
  const pomijajHIBP = !!req.body.pomijaj_hibp;
    const hibpErr = await walidujHasloHIBP(haslo, pomijajHIBP);
    if (hibpErr) return res.status(400).json({ error: hibpErr });

    const haslo_hash = await hashHaslo(haslo);

    // Walidacja formatu email i telefonu
    const emailErr = walidujEmail(email);
    if (emailErr) return res.status(400).json({ error: emailErr });
    const telefonErr = walidujTelefon(req.body.telefon);
    if (telefonErr) return res.status(400).json({ error: telefonErr });

    // Sprawdź unikalność loginu i emaila
    const conflict = await db.query(
      `SELECT login, email_hmac FROM uzytkownicy WHERE login=$1 OR (email_hmac=$2 AND email_hmac IS NOT NULL)`,
      [login, hmacField(email)]
    );
    if (conflict.rows.length > 0) {
      const row = conflict.rows[0];
      if (row.login === login) return res.status(409).json({ error: 'Login już zajęty' });
      if (email && row.email_hmac === hmacField(email)) return res.status(409).json({ error: 'Email już zajęty' });
    }

    const emailEnc = encryptField(email);
    const emailHmac = hmacField(email);
    const telefonEnc = encryptField(formatTelefon(req.body.telefon));

    const result = await db.query(
      `INSERT INTO uzytkownicy (login, haslo_hash, rola, uczen_id, email_enc, email_hmac, imie, nazwisko, telefon_enc, sms_powiadomienia, pomijaj_hibp)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING id, login, rola, uczen_id, email_enc, email_hmac, imie, nazwisko, telefon_enc, sms_powiadomienia, pomijaj_hibp`,
      [login, haslo_hash, rola, uczen_id || null, emailEnc, emailHmac, imie || null, nazwisko || null, telefonEnc, req.body.sms_powiadomienia || false, pomijajHIBP]
    );
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'add_uzytkownik', zasob: req.originalUrl,
      szczegoly: `${login} | rola: ${rola}${imie || nazwisko ? ' | ' + [imie, nazwisko].filter(Boolean).join(' ') : ''}` });
    res.status(201).json(decryptUser(result.rows[0]));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Login lub email już zajęty' });
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /uzytkownicy/:id/wyloguj — admin unieważnia sesję konkretnego użytkownika
router.post('/:id/wyloguj', requireAdmin, async (req, res) => {
  try {
    await db.query(
      'UPDATE uzytkownicy SET sessions_invalidated_at=NOW() WHERE id=$1',
      [req.params.id]
    );
    await log({ uzytkownik_id: req.user.id, ip: req.ip, akcja: 'sesja_uniewaznienie',
      szczegoly: `Unieważniono sesję użytkownika: ${req.params.id}`, sukces: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /uzytkownicy/wyloguj-wszystkich — admin unieważnia wszystkie sesje
router.post('/wyloguj-wszystkich', requireAdmin, async (req, res) => {
  try {
    const result = await db.query(
      'UPDATE uzytkownicy SET sessions_invalidated_at=NOW() WHERE id != $1',
      [req.user.id] // nie wylogowuj siebie
    );
    await log({ uzytkownik_id: req.user.id, ip: req.ip, akcja: 'sesja_uniewaznienie',
      szczegoly: `Unieważniono sesje wszystkich użytkowników (${result.rowCount})`, sukces: true });
    res.json({ ok: true, wylogowano: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// GET /uzytkownicy/me — profil zalogowanego użytkownika
router.get('/me', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, login, rola, uczen_id, email_enc, telefon_enc, sms_powiadomienia FROM uzytkownicy WHERE id=$1',
      [req.user.id]
    );
    res.json(decryptUser(result.rows[0]) || {});
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /uzytkownicy/me/sms — użytkownik sam zmienia swoje ustawienia SMS
router.patch('/me/sms', requireAuth, async (req, res) => {
  const { sms_powiadomienia } = req.body;
  try {
    await db.query(
      'UPDATE uzytkownicy SET sms_powiadomienia=$1 WHERE id=$2',
      [!!sms_powiadomienia, req.user.id]
    );
    res.json({ ok: true, sms_powiadomienia: !!sms_powiadomienia });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /uzytkownicy/:id
router.patch('/:id', requireAdmin, async (req, res) => {
  const { rola } = req.body;
  if (rola && !['admin', 'ksiegowy', 'podglad_pelny', 'podglad'].includes(rola)) {
    return res.status(400).json({ error: 'Niedozwolona rola' });
  }
  try {
    const stary = await db.query('SELECT login, rola, email_enc, email_hmac, imie, nazwisko, telefon_enc, uczen_id, sms_powiadomienia, pomijaj_hibp FROM uzytkownicy WHERE id=$1', [req.params.id]);
    const staryRow = stary.rows[0];
    if (!staryRow) return res.status(404).json({ error: 'Nie znaleziono' });

    // Pola nieprzysłane zostają bez zmian; pusty tekst je czyści
    const pole = (nazwa, dotychczas) => (req.body[nazwa] !== undefined ? req.body[nazwa] || null : dotychczas);
    const staryEmail = decryptField(staryRow.email_enc);
    const email = pole('email', staryEmail);
    const uczen_id = pole('uczen_id', staryRow.uczen_id);
    const imie = pole('imie', staryRow.imie);
    const nazwisko = pole('nazwisko', staryRow.nazwisko);

    // Zmiana roli wymaga świeżego potwierdzenia tożsamości; zmiana emaila także,
    // bo na ten adres idzie link do ustawienia hasła
    const zmianaRoli = rola && rola !== staryRow.rola;
    if ((zmianaRoli || email !== staryEmail) && !hasStepUp(req)) return odmowaStepUp(res);

    // Rola podglad wymaga przypisanego ucznia
    const nowaRola = rola || staryRow?.rola;
    if (nowaRola === 'podglad' && !uczen_id)
      return res.status(400).json({ error: 'Rola "Podgląd" wymaga przypisania ucznia' });

    // Nie pozwól jedynemu adminowi zmienić sobie roli
    if (staryRow?.rola === 'admin' && rola && rola !== 'admin' && req.params.id === req.user.id) {
      const adminCount = await db.query("SELECT COUNT(*) FROM uzytkownicy WHERE rola='admin'");
      if (parseInt(adminCount.rows[0].count) <= 1) {
        return res.status(400).json({ error: 'Nie możesz zmienić roli — jesteś jedynym administratorem.' });
      }
    }

    // Walidacja formatu email i telefonu przy edycji
    if (email) {
      const emailErr = walidujEmail(email);
      if (emailErr) return res.status(400).json({ error: emailErr });
    }
    if (req.body.telefon) {
      const telefonErr = walidujTelefon(req.body.telefon);
      if (telefonErr) return res.status(400).json({ error: telefonErr });
    }

    // Sprawdź czy email nie jest zajęty przez innego użytkownika
    if (email && hmacField(email) !== staryRow?.email_hmac) {
      const emailConflict = await db.query(
        'SELECT id FROM uzytkownicy WHERE email_hmac=$1 AND id!=$2',
        [hmacField(email), req.params.id]
      );
      if (emailConflict.rows.length > 0) return res.status(409).json({ error: 'Email już zajęty' });
    }

    // Przygotuj zaszyfrowane wartości przed UPDATE
    const nowyTelefon = req.body.telefon !== undefined ? formatTelefon(req.body.telefon) : decryptField(staryRow?.telefon_enc) || null;
    const updateEmailEnc = encryptField(email);
    const updateEmailHmac = hmacField(email);
    const updateTelefonEnc = nowyTelefon ? encryptField(nowyTelefon) : null;

    const result = await db.query(
      `UPDATE uzytkownicy SET
        rola = COALESCE($1, rola),
        email_enc = $2,
        email_hmac = $3,
        uczen_id = $4,
        imie = $5,
        nazwisko = $6,
        telefon_enc = $7,
        sms_powiadomienia = $8,
        pomijaj_hibp = $9
       WHERE id = $10
       RETURNING id, login, rola, uczen_id, email_enc, imie, nazwisko, telefon_enc, sms_powiadomienia, pomijaj_hibp, mfa_enabled, mfa_wymuszone, force_password_change`,
      [
        rola || null, updateEmailEnc, updateEmailHmac, uczen_id, imie, nazwisko,
        updateTelefonEnc,
        req.body.sms_powiadomienia !== undefined ? !!req.body.sms_powiadomienia : staryRow?.sms_powiadomienia || false,
        req.body.pomijaj_hibp !== undefined ? !!req.body.pomijaj_hibp : staryRow?.pomijaj_hibp || false,
        req.params.id,
      ]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });

    const zmiany = [];
    if (staryRow) {
      if (rola && staryRow.rola !== rola) {
        zmiany.push(`rola: ${staryRow.rola} → ${rola}`);
        // Unieważnij sesję przy zmianie roli — stary JWT miał starą rolę
        await db.query('UPDATE uzytkownicy SET sessions_invalidated_at=NOW() WHERE id=$1', [req.params.id]);
      }
      if (staryEmail !== email) zmiany.push(`email: ${staryEmail || '—'} → ${email || '—'}`);
      if (decryptField(staryRow.telefon_enc) !== nowyTelefon) zmiany.push(`telefon: zmieniony`);
      if (staryRow.imie !== imie) zmiany.push(`imię: ${staryRow.imie || '—'} → ${imie || '—'}`);
      if (staryRow.nazwisko !== nazwisko) zmiany.push(`nazwisko: ${staryRow.nazwisko || '—'} → ${nazwisko || '—'}`);
      if (staryRow.uczen_id !== uczen_id) zmiany.push(`uczeń: ${staryRow.uczen_id || '—'} → ${uczen_id || '—'}`);
    }
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_uzytkownik', zasob: req.originalUrl,
      szczegoly: `${result.rows[0].login}${zmiany.length ? ' | ' + zmiany.join(', ') : ''}` });
    res.json(decryptUser(result.rows[0]));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email już zajęty' });
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /uzytkownicy/:id/reset-mfa — admin resetuje MFA użytkownika
router.patch('/:id/reset-mfa', requireAdmin, requireStepUp, async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: 'Nie możesz zresetować własnego MFA w ten sposób. Użyj Ustawień.' });
  }
  try {
    const du = await db.query('SELECT login FROM uzytkownicy WHERE id=$1', [req.params.id]);
    await db.query(
      'UPDATE uzytkownicy SET mfa_enabled=FALSE, mfa_secret=NULL, mfa_backup_codes=NULL WHERE id=$1',
      [req.params.id]
    );
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_uzytkownik', zasob: req.originalUrl,
      szczegoly: `${du.rows[0]?.login} | MFA zresetowane przez admina` });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /uzytkownicy/:id/mfa-wymuszone
router.patch('/:id/mfa-wymuszone', requireAdmin, async (req, res) => {
  const { wymuszone } = req.body;
  try {
    const r = await db.query('UPDATE uzytkownicy SET mfa_wymuszone=$1 WHERE id=$2 RETURNING login', [!!wymuszone, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'mfa_wymuszone', zasob: req.originalUrl,
      szczegoly: `${r.rows[0].login} | wymuszenie MFA: ${wymuszone ? 'włączone' : 'wyłączone'}` });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /uzytkownicy/:id/wymus-zmiane-hasla
router.patch('/:id/wymus-zmiane-hasla', requireAdmin, async (req, res) => {
  try {
    // Kończy też otwarte sesje — inaczej wymuszenie zadziała dopiero po ponownym logowaniu
    const r = await db.query(
      'UPDATE uzytkownicy SET force_password_change=TRUE, sessions_invalidated_at=NOW() WHERE id=$1 RETURNING login', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'wymus_zmiane_hasla', zasob: req.originalUrl,
      szczegoly: `${r.rows[0].login} | wymuszona zmiana hasła, sesje zakończone` });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /uzytkownicy/:id/cofnij-wymuszenie-hasla
router.patch('/:id/cofnij-wymuszenie-hasla', requireAdmin, async (req, res) => {
  try {
    const r = await db.query('UPDATE uzytkownicy SET force_password_change=FALSE WHERE id=$1 RETURNING login', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'cofnij_wymuszenie_hasla', zasob: req.originalUrl,
      szczegoly: `${r.rows[0].login} | cofnięto wymuszenie zmiany hasła` });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// DELETE /uzytkownicy/:id
router.delete('/:id', requireAdmin, requireStepUp, async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: 'Nie możesz usunąć własnego konta' });
  }
  try {
    const du = await db.query('SELECT login, rola, imie, nazwisko FROM uzytkownicy WHERE id=$1', [req.params.id]);
    await db.query('DELETE FROM uzytkownicy WHERE id=$1', [req.params.id]);
    const du2 = du.rows[0];
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'delete_uzytkownik', zasob: req.originalUrl,
      szczegoly: du2 ? `${du2.login} | rola: ${du2.rola}${du2.imie || du2.nazwisko ? ' | ' + [du2.imie, du2.nazwisko].filter(Boolean).join(' ') : ''}` : '' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /uzytkownicy/import-csv
// CSV: login;haslo;rola;email;imie;nazwisko;telefon;sms_powiadomienia
router.post('/import-csv', requireAdmin, requireStepUp, jsonImport, async (req, res) => {
  const { csv } = req.body;
  if (typeof csv !== 'string' || !csv.trim()) return res.status(400).json({ error: 'Brak danych CSV' });

  const lines = csv.trim().split('\n').filter(Boolean);
  // Pomiń nagłówek jeśli istnieje
  const dataLines = lines[0].toLowerCase().startsWith('login') ? lines.slice(1) : lines;

  const results = { dodano: 0, pominieto: 0, bledy: [] };
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    for (let i = 0; i < dataLines.length; i++) {
      const cols = parseCsvLine(dataLines[i]);
      const [
        login = '', haslo = '', rola = 'podglad',
        email = '', imie = '', nazwisko = '',
        telefon = '', sms_pow = '',
      ] = cols;

      if (!login || !haslo) {
        results.bledy.push(`Wiersz ${i + 1}: brak loginu lub hasła`);
        results.pominieto++;
        continue;
      }
      if (!['admin', 'ksiegowy', 'podglad', 'podglad_pelny'].includes(rola)) {
        results.bledy.push(`Wiersz ${i + 1}: nieznana rola "${rola}" (dozwolone: admin, ksiegowy, podglad_pelny, podglad)`);
        results.pominieto++;
        continue;
      }
      if (email) {
        const emailErr = walidujEmail(email);
        if (emailErr) { results.bledy.push(`Wiersz ${i + 1}: ${emailErr}`); results.pominieto++; continue; }
      }
      const telFormatted = telefon ? formatTelefon(telefon) : null;
      if (telefon && !telFormatted) {
        results.bledy.push(`Wiersz ${i + 1}: nieprawidłowy numer telefonu "${telefon}"`);
        results.pominieto++;
        continue;
      }
      const smsEnabled = ['tak', 'true', '1', 'yes'].includes(sms_pow.toLowerCase());

      try {
        const haslo_hash = await hashHaslo(haslo);
        // SAVEPOINT — błąd jednego wiersza nie może unieważnić całego importu
        await client.query('SAVEPOINT wiersz');
        await client.query(
          `INSERT INTO uzytkownicy (login, haslo_hash, rola, email_enc, email_hmac, imie, nazwisko, telefon_enc, sms_powiadomienia, force_password_change)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)`,
          [login, haslo_hash, rola, encryptField(email), hmacField(email), imie || null, nazwisko || null, encryptField(telFormatted), smsEnabled]
        );
        await client.query('RELEASE SAVEPOINT wiersz');
        results.dodano++;
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT wiersz');
        if (e.code === '23505') {
          results.bledy.push(`Wiersz ${i + 1}: login lub email "${login}" już istnieje`);
        } else {
          results.bledy.push(`Wiersz ${i + 1}: ${e.message}`);
        }
        results.pominieto++;
      }
    }
    await client.query('COMMIT');
    res.json(results);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Błąd importu' });
  } finally {
    client.release();
  }
});

// POST /uzytkownicy/:id/wyslij-zaproszenie — wyślij mail powitalny z linkiem
router.post('/:id/wyslij-zaproszenie', requireAdmin, requireStepUp, async (req, res) => {
  try {
    const result = await db.query('SELECT login, email_enc FROM uzytkownicy WHERE id=$1', [req.params.id]);
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'Nie znaleziono użytkownika' });
    const userEmail = decryptField(user.email_enc);
    if (!userEmail) return res.status(400).json({ error: 'Użytkownik nie ma adresu email' });

    // Wygeneruj nowy token — czas ważności z body (domyślnie 15 minut)
    const minuty = Math.min(Math.max(parseInt(req.body?.link_expiry_minutes, 10) || 15, 5), 10080); // 5 min – 7 dni
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const wygasaO = new Date(Date.now() + minuty * 60 * 1000);

    await db.query(
      'INSERT INTO tokeny_reset (uzytkownik_id, token_hash, wygasa_o) VALUES ($1,$2,$3)',
      [req.params.id, tokenHash, wygasaO]
    );

    const resetUrl = `${process.env.APP_URL}/reset-hasla?token=${token}`;
    const expiryLabel = minuty >= 10080 ? '7 dni' : minuty >= 7200 ? '5 dni' : minuty >= 2880 ? '2 dni'
      : minuty >= 1440 ? '1 dzien' : minuty >= 360 ? '6 godzin' : minuty >= 120 ? '2 godziny'
      : minuty >= 60 ? '1 godzine' : `${minuty} minut`;
    await sendWelcome(userEmail, user.login, resetUrl, expiryLabel);

    // Dopiero po udanej wysyłce — awaria poczty nie może odciąć użytkownika od konta
    // Unieważnij stare tokeny resetu
    await db.query('UPDATE tokeny_reset SET wykorzystany=TRUE WHERE uzytkownik_id=$1 AND token_hash<>$2', [req.params.id, tokenHash]);
    // Ustaw losowe hasło i flagę — tylko link z maila pozwoli się zalogować
    const randomHaslo = crypto.randomBytes(32).toString('hex');
    const randomHash = await hashHaslo(randomHaslo);
    await db.query(
      'UPDATE uzytkownicy SET haslo_hash=$1, sessions_invalidated_at=NOW(), awaiting_password_reset=TRUE WHERE id=$2',
      [randomHash, req.params.id]
    );

    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_uzytkownik', zasob: req.originalUrl,
      szczegoly: `${user.login} | wysłano zaproszenie` });

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd wysyłki: ' + err.message });
  }
});

// GET /uzytkownicy/export-csv
router.get('/export-csv', requireKsiegowy, requireStepUp, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT u.login, u.imie, u.nazwisko, u.rola, u.email_enc, u.email_hmac, u.telefon_enc, u.sms_powiadomienia,
              uc.imie AS uczen_imie, uc.nazwisko AS uczen_nazwisko
       FROM uzytkownicy u
       LEFT JOIN ucznowie uc ON uc.id = u.uczen_id
       ORDER BY u.login`
    );
    const bom = '\uFEFF';
    const header = 'Login;Imie;Nazwisko;Rola;Email;Telefon;SMS_powiadomienia;Uczen_imie;Uczen_nazwisko\n';
    const rows = result.rows.map(r => csvRow([
      r.login, r.imie, r.nazwisko, r.rola,
      decryptField(r.email_enc), decryptField(r.telefon_enc),
      r.sms_powiadomienia ? 'tak' : 'nie',
      r.uczen_imie, r.uczen_nazwisko,
    ])).join('\n');
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'eksport_uzytkownicy', zasob: req.originalUrl,
      szczegoly: `Wyeksportowano ${result.rows.length} kont` });
    res.setHeader('Content-Type', 'text/csv;charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="uzytkownicy-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(bom + header + rows);
  } catch (err) {
    res.status(500).json({ error: 'Blad eksportu' });
  }
});

export default router;
