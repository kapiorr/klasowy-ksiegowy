import { Router } from 'express';
import { validateBody } from '../validate.js';

import db from '../db.js';
import { requireAuth, requireKsiegowy, requireStepUp } from '../middleware/auth.js';
import { jsonImport } from '../bodyParsers.js';
import { log, getIP } from '../logger.js';
import { csvRow, parseCsvLine } from '../csv.js';
import { decryptField } from '../fieldCrypto.js';

const router = Router();


// Nowy uczeń dołącza tylko do aktywnych składek — w archiwalnych powstałyby fałszywe zaległości
function przypiszDoAktywnychSkladek(client, uczenIds) {
  return client.query(
    `INSERT INTO skladka_ucznowie (skladka_id, uczen_id)
     SELECT s.id, u.id FROM skladki s CROSS JOIN unnest($1::uuid[]) AS u(id)
     WHERE s.status = 'aktywna' ON CONFLICT DO NOTHING`,
    [uczenIds]
  );
}

// GET /ucznowie?wszyscy=1
router.get('/', requireAuth, async (req, res) => {
  try {
    // Domyślnie tylko aktywni; ?wszyscy=1 zwraca wszystkich
    // Rodzic (podglad) widzi tylko własne dziecko, nie listę całej klasy
    if (req.user.rola === 'podglad') {
      const own = await db.query('SELECT * FROM ucznowie WHERE id=$1', [req.user.uczen_id]);
      return res.json(own.rows);
    }
    const where = req.query.wszyscy === '1' ? '' : 'WHERE aktywny = TRUE';
    const result = await db.query(`SELECT * FROM ucznowie ${where} ORDER BY nazwisko, imie`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /ucznowie
router.post('/', requireKsiegowy, validateBody({
  imie: { type: 'string', required: true, max: 100 },
  nazwisko: { type: 'string', required: true, max: 100 },
}), async (req, res) => {
  const { imie, nazwisko } = req.body;
  if (!imie || !nazwisko) return res.status(400).json({ error: 'Imię i nazwisko są wymagane' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'INSERT INTO ucznowie (imie, nazwisko) VALUES ($1,$2) RETURNING *',
      [imie.trim(), nazwisko.trim()]
    );
    const uczen = result.rows[0];
    await przypiszDoAktywnychSkladek(client, [uczen.id]);
    await client.query('COMMIT');
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'add_uczen', zasob: req.originalUrl,
      szczegoly: `${uczen.nazwisko} ${uczen.imie}` });
    res.status(201).json(uczen);
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Błąd serwera' });
  } finally {
    client.release();
  }
});

// POST /ucznowie/import-csv
// CSV: imie;nazwisko  (pierwsza linia może być nagłówkiem)
router.post('/import-csv', requireKsiegowy, jsonImport, async (req, res) => {
  const { csv } = req.body;
  if (typeof csv !== 'string' || !csv.trim()) return res.status(400).json({ error: 'Brak danych CSV' });

  const lines = csv.trim().split('\n').filter(Boolean);
  const results = { dodano: 0, pominieto: 0, bledy: [] };
  const client = await db.connect();

  const noweIds = [];

  try {
    await client.query('BEGIN');
    for (let i = 0; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const [imie, nazwisko] = cols;

      // Pomiń nagłówek
      if (i === 0 && (!imie || imie.toLowerCase() === 'imie' || imie.toLowerCase() === 'imię')) {
        continue;
      }
      if (!imie || !nazwisko) {
        results.bledy.push(`Wiersz ${i + 1}: brak imienia lub nazwiska`);
        results.pominieto++;
        continue;
      }

      const result = await client.query(
        'INSERT INTO ucznowie (imie, nazwisko) VALUES ($1,$2) RETURNING id',
        [imie, nazwisko]
      );
      noweIds.push(result.rows[0].id);
      results.dodano++;
    }
    if (noweIds.length > 0) await przypiszDoAktywnychSkladek(client, noweIds);
    await client.query('COMMIT');
    res.json(results);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Błąd importu: ' + err.message });
  } finally {
    client.release();
  }
});

// PATCH /ucznowie/:id/aktywny — toggle aktywności ucznia
router.patch('/:id/aktywny', requireKsiegowy, async (req, res) => {
  const { aktywny } = req.body;
  try {
    const result = await db.query(
      'UPDATE ucznowie SET aktywny=$1 WHERE id=$2 RETURNING *',
      [!!aktywny, req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    const u = result.rows[0];
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: u.aktywny ? 'uczen_aktywowany' : 'uczen_dezaktywowany',
      zasob: req.originalUrl, szczegoly: `${u.nazwisko} ${u.imie}` });
    res.json(u);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PUT /ucznowie/:id
router.put('/:id', requireKsiegowy, validateBody({
  imie: { type: 'string', required: true, max: 100 },
  nazwisko: { type: 'string', required: true, max: 100 },
}), async (req, res) => {
  const { imie, nazwisko } = req.body;
  try {
    const stary = await db.query('SELECT imie, nazwisko FROM ucznowie WHERE id=$1', [req.params.id]);
    const staryRow = stary.rows[0];
    const result = await db.query(
      'UPDATE ucznowie SET imie=$1, nazwisko=$2 WHERE id=$3 RETURNING *',
      [imie.trim(), nazwisko.trim(), req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    const zmiany = [];
    if (staryRow) {
      if (staryRow.imie !== imie.trim()) zmiany.push(`imię: "${staryRow.imie}" → "${imie.trim()}"`);
      if (staryRow.nazwisko !== nazwisko.trim()) zmiany.push(`nazwisko: "${staryRow.nazwisko}" → "${nazwisko.trim()}"`);
    }
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_uczen', zasob: req.originalUrl,
      szczegoly: `${result.rows[0].nazwisko} ${result.rows[0].imie}${zmiany.length ? ' | ' + zmiany.join(', ') : ''}` });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// DELETE /ucznowie/:id
router.delete('/:id', requireKsiegowy, requireStepUp, async (req, res) => {
  try {
    const du = await db.query('SELECT imie, nazwisko FROM ucznowie WHERE id=$1', [req.params.id]);
    await db.query('DELETE FROM ucznowie WHERE id=$1', [req.params.id]);
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'delete_uczen', zasob: req.originalUrl,
      szczegoly: du.rows[0] ? `${du.rows[0].nazwisko} ${du.rows[0].imie}` : '' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /ucznowie/:id/anonimizuj — RODO: usunięcie danych osobowych ucznia z zachowaniem
// księgowości (wpłaty zostają, ale nie da się ich powiązać z osobą)
// Kasuje też konta rodziców (rola 'podglad') powiązane z uczniem, a imię i nazwisko ucznia
// w dzienniku zdarzeń zastępuje wpisem zanonimizowanym.
router.post('/:id/anonimizuj', requireKsiegowy, requireStepUp, async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const du = await client.query('SELECT id, imie, nazwisko FROM ucznowie WHERE id=$1 FOR UPDATE', [req.params.id]);
    const u = du.rows[0];
    if (!u) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Nie znaleziono' }); }
    if (u.nazwisko.startsWith('Zanonimizowany')) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Uczeń jest już zanonimizowany' });
    }
    const stareDane = `${u.nazwisko} ${u.imie}`;
    const nowe = `Zanonimizowany #${u.id.slice(0, 8)}`;

    // konta rodziców powiązane z uczniem (rola podgląd) — usuń; inne tylko odepnij
    const konta = await client.query(
      `DELETE FROM uzytkownicy WHERE uczen_id=$1 AND rola='podglad' RETURNING id`, [u.id]);
    await client.query('UPDATE uzytkownicy SET uczen_id=NULL WHERE uczen_id=$1', [u.id]);

    await client.query(
      `UPDATE ucznowie SET imie='Uczeń', nazwisko=$2, aktywny=FALSE WHERE id=$1`, [u.id, nowe]);
    // dziennik zdarzeń: podmień imię i nazwisko ucznia
    const logi = await client.query(
      `UPDATE logi SET szczegoly = replace(szczegoly, $1, $2) WHERE position($1 in szczegoly) > 0`,
      [stareDane, nowe]);
    // notatki przy wpłatach bywają opisem osoby (np. „wpłaciła mama Ani”)
    await client.query('UPDATE wplaty SET notatka=NULL WHERE uczen_id=$1', [u.id]);
    await client.query('COMMIT');
    // w logu nie zapisujemy już danych osobowych — tylko identyfikator
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'anonimizuj_uczen', zasob: req.originalUrl,
      szczegoly: `${nowe} | usunięte konta: ${konta.rowCount} | poprawione wpisy logu: ${logi.rowCount}` });
    res.json({ ok: true, usuniete_konta: konta.rowCount });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  } finally {
    client.release();
  }
});

// GET /ucznowie/:id/eksport — RODO art. 15: kopia danych ucznia (JSON)
router.get('/:id/eksport', requireKsiegowy, requireStepUp, async (req, res) => {
  try {
    const du = await db.query('SELECT id, imie, nazwisko, aktywny, created_at FROM ucznowie WHERE id=$1', [req.params.id]);
    const uczen = du.rows[0];
    if (!uczen) return res.status(404).json({ error: 'Nie znaleziono' });
    const wplaty = await db.query(
      `SELECT w.kwota, w.data, w.notatka, s.nazwa AS skladka
       FROM wplaty w JOIN skladki s ON s.id = w.skladka_id
       WHERE w.uczen_id=$1 ORDER BY w.data`, [uczen.id]);
    const konta = await db.query(
      `SELECT login, imie, nazwisko, rola, email_enc, telefon_enc, created_at
       FROM uzytkownicy WHERE uczen_id=$1`, [uczen.id]);
    const out = {
      wygenerowano: new Date().toISOString(),
      uczen,
      wplaty: wplaty.rows,
      konta_rodzicow: konta.rows.map(k => ({
        login: k.login, imie: k.imie, nazwisko: k.nazwisko, rola: k.rola,
        email: decryptField(k.email_enc) || null, telefon: decryptField(k.telefon_enc) || null,
        utworzono: k.created_at,
      })),
    };
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'eksport_uczen', zasob: req.originalUrl,
      szczegoly: `${uczen.nazwisko} ${uczen.imie}` });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="uczen-${uczen.id.slice(0, 8)}-${new Date().toISOString().split('T')[0]}.json"`);
    res.send(JSON.stringify(out, null, 2));
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// GET /ucznowie/export-csv
router.get('/export-csv', requireKsiegowy, requireStepUp, async (req, res) => {
  try {
    const result = await db.query('SELECT imie, nazwisko, aktywny FROM ucznowie ORDER BY nazwisko, imie');
    const bom = '\uFEFF';
    const header = 'Imie;Nazwisko;Aktywny\n';
    const rows = result.rows.map(r => csvRow([r.imie, r.nazwisko, r.aktywny ? 'tak' : 'nie'])).join('\n');
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'eksport_ucznowie', zasob: req.originalUrl,
      szczegoly: `Wyeksportowano ${result.rows.length} uczniów` });
    res.setHeader('Content-Type', 'text/csv;charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ucznowie-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(bom + header + rows);
  } catch (err) {
    res.status(500).json({ error: 'Blad eksportu' });
  }
});

export default router;
