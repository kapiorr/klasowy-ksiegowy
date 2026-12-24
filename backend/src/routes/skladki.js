import { Router } from 'express';
import { validateBody } from '../validate.js';

import db from '../db.js';
import { requireAuth, requireKsiegowy, requireStepUp } from '../middleware/auth.js';
import { log, getIP } from '../logger.js';

const router = Router();

const STATUSY = ['aktywna', 'zakonczona', 'wstrzymana'];

// Middleware: zmiany tylko w aktywnej składce (:id)
async function tylkoAktywna(req, res, next) {
  const s = await db.query('SELECT status FROM skladki WHERE id=$1', [req.params.id]);
  if (!s.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
  if (s.rows[0].status !== 'aktywna') {
    return res.status(400).json({ error: 'Składka nie jest aktywna — zmiany są zablokowane' });
  }
  next();
}

// GET /skladki
router.get('/', requireAuth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        s.*,
        COALESCE(su.liczba_uczniow, 0)                    AS liczba_uczniow,
        COALESCE(su.liczba_uczniow, 0) * s.kwota_na_osobe AS cel_lacznie,
        COALESCE(w.zebrano_lacznie, 0)                    AS zebrano_lacznie,
        COALESCE(w.ogolne_lacznie, 0)                     AS wplaty_ogolne_lacznie,
        COALESCE(wy.wyplacono_lacznie, 0)                 AS wyplacono_lacznie,
        COALESCE(w.zebrano_lacznie, 0) + COALESCE(w.ogolne_lacznie, 0) - COALESCE(wy.wyplacono_lacznie, 0) AS saldo
      FROM skladki s
      LEFT JOIN (
        SELECT skladka_id, COUNT(*) AS liczba_uczniow
        FROM skladka_ucznowie
        GROUP BY skladka_id
      ) su ON su.skladka_id = s.id
      LEFT JOIN (
        SELECT skladka_id,
               SUM(kwota) FILTER (WHERE uczen_id IS NOT NULL) AS zebrano_lacznie,
               SUM(kwota) FILTER (WHERE uczen_id IS NULL)     AS ogolne_lacznie
        FROM wplaty
        GROUP BY skladka_id
      ) w ON w.skladka_id = s.id
      LEFT JOIN (
        SELECT skladka_id, SUM(kwota) AS wyplacono_lacznie
        FROM wyplaty
        GROUP BY skladka_id
      ) wy ON wy.skladka_id = s.id
      ORDER BY s.kolejnosc ASC, s.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// GET /skladki/:id
router.get('/:id', requireAuth, async (req, res) => {
  try {
    // Pobierz składkę z pełnymi statystykami (tak samo jak lista)
    const skladkaQ = await db.query(`
      SELECT
        s.*,
        COALESCE(su.liczba_uczniow, 0)                    AS liczba_uczniow,
        COALESCE(su.liczba_uczniow, 0) * s.kwota_na_osobe AS cel_lacznie,
        COALESCE(w.zebrano_lacznie, 0)                    AS zebrano_lacznie,
        COALESCE(w.ogolne_lacznie, 0)                     AS wplaty_ogolne_lacznie,
        COALESCE(wy.wyplacono_lacznie, 0)                 AS wyplacono_lacznie,
        COALESCE(w.zebrano_lacznie, 0) + COALESCE(w.ogolne_lacznie, 0) - COALESCE(wy.wyplacono_lacznie, 0) AS saldo
      FROM skladki s
      LEFT JOIN (SELECT skladka_id, COUNT(*) AS liczba_uczniow FROM skladka_ucznowie GROUP BY skladka_id) su ON su.skladka_id = s.id
      LEFT JOIN (SELECT skladka_id, SUM(kwota) FILTER (WHERE uczen_id IS NOT NULL) AS zebrano_lacznie, SUM(kwota) FILTER (WHERE uczen_id IS NULL) AS ogolne_lacznie FROM wplaty GROUP BY skladka_id) w ON w.skladka_id = s.id
      LEFT JOIN (SELECT skladka_id, SUM(kwota) AS wyplacono_lacznie FROM wyplaty GROUP BY skladka_id) wy ON wy.skladka_id = s.id
      WHERE s.id = $1
    `, [req.params.id]);
    if (!skladkaQ.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });

    let wplatyQ;
    if (req.user.rola === 'podglad') {
      wplatyQ = await db.query(
        'SELECT * FROM wplaty_summary WHERE skladka_id=$1 AND uczen_id=$2',
        [req.params.id, req.user.uczen_id]
      );
    } else {
      wplatyQ = await db.query(
        'SELECT * FROM wplaty_summary WHERE skladka_id=$1 ORDER BY nazwisko, imie',
        [req.params.id]
      );
    }

    // Dla podglądu — pobierz też pełne liczniki uczniów
    let liczniki = null;
    if (req.user.rola === 'podglad') {
      const lQ = await db.query(`
        SELECT
          COUNT(*) FILTER (WHERE COALESCE(w.wplacono,0) >= s.kwota_na_osobe) AS zaplacili,
          COUNT(*) FILTER (WHERE COALESCE(w.wplacono,0) > 0 AND COALESCE(w.wplacono,0) < s.kwota_na_osobe) AS czesciowo,
          COUNT(*) FILTER (WHERE COALESCE(w.wplacono,0) = 0) AS niezaplacili,
          COALESCE(SUM(og.kwota), 0) AS ogolne
        FROM skladka_ucznowie su
        JOIN skladki s ON s.id = su.skladka_id
        LEFT JOIN (
          SELECT uczen_id, skladka_id, SUM(kwota) AS wplacono FROM wplaty GROUP BY uczen_id, skladka_id
        ) w ON w.uczen_id = su.uczen_id AND w.skladka_id = su.skladka_id
        LEFT JOIN (
          SELECT skladka_id, SUM(kwota) AS kwota FROM wplaty WHERE uczen_id IS NULL GROUP BY skladka_id
        ) og ON og.skladka_id = su.skladka_id
        WHERE su.skladka_id = $1
      `, [req.params.id]);
      liczniki = lQ.rows[0];
    }

    res.json({ ...skladkaQ.rows[0], wplaty: wplatyQ.rows, liczniki });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /skladki — tworzy składkę i przypisuje wszystkich uczniów
router.post('/', requireKsiegowy, validateBody({
  nazwa: { type: 'string', required: true, max: 200 },
  kwota_na_osobe: { type: 'number', required: true, min: 0.01, max: 99999 },
  opis: { type: 'string', max: 2000 },
}), async (req, res) => {
  const { nazwa, kwota_na_osobe, termin, opis } = req.body;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const s = await client.query(
      'INSERT INTO skladki (nazwa, kwota_na_osobe, termin, opis) VALUES ($1,$2,$3,$4) RETURNING *',
      [nazwa.trim(), kwota_na_osobe, termin || null, opis?.trim() || null]
    );
    // Przypisz tylko aktywnych uczniów
    await client.query(
      `INSERT INTO skladka_ucznowie (skladka_id, uczen_id)
       SELECT $1, id FROM ucznowie WHERE aktywny = TRUE`,
      [s.rows[0].id]
    );
    await client.query('COMMIT');
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'add_skladka', zasob: req.originalUrl,
      szczegoly: `${s.rows[0].nazwa} | ${s.rows[0].kwota_na_osobe} zł/os${s.rows[0].termin ? ' | termin: ' + new Date(s.rows[0].termin).toLocaleDateString('pl-PL') : ''}` });
    res.status(201).json(s.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  } finally {
    client.release();
  }
});

// PUT /skladki/:id
router.put('/:id', requireKsiegowy, validateBody({
  nazwa: { type: 'string', required: true, max: 200 },
  kwota_na_osobe: { type: 'number', required: true, min: 0.01, max: 99999 },
  opis: { type: 'string', max: 2000 },
  status: { enum: STATUSY },
}), async (req, res) => {
  const { nazwa, kwota_na_osobe, termin, opis, status } = req.body;
  try {
    const stara = await db.query('SELECT nazwa, kwota_na_osobe, status FROM skladki WHERE id=$1', [req.params.id]);
    const stareRow = stara.rows[0];
    if (!stareRow) return res.status(404).json({ error: 'Nie znaleziono' });
    if (stareRow.status === 'zakonczona') {
      return res.status(400).json({ error: 'Składka archiwalna jest tylko do odczytu' });
    }
    const result = await db.query(
      `UPDATE skladki SET nazwa=$1, kwota_na_osobe=$2, termin=$3, opis=$4, status=$5 WHERE id=$6 RETURNING *`,
      [nazwa.trim(), kwota_na_osobe, termin || null, opis?.trim() || null, status || stareRow.status, req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    const zmiany = [];
    if (stareRow) {
      if (stareRow.nazwa !== nazwa.trim()) zmiany.push(`nazwa: "${stareRow.nazwa}" → "${nazwa.trim()}"`);
      if (parseFloat(stareRow.kwota_na_osobe) !== parseFloat(kwota_na_osobe))
        zmiany.push(`kwota: ${parseFloat(stareRow.kwota_na_osobe).toFixed(2)} → ${parseFloat(kwota_na_osobe).toFixed(2)} zł`);
    }
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_skladka', zasob: req.originalUrl,
      szczegoly: `${nazwa.trim()}${zmiany.length ? ' | ' + zmiany.join(', ') : ''}` });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /skladki/:id/status — zmień status składki
router.patch('/:id/status', requireKsiegowy, async (req, res) => {
  const { status } = req.body;
  if (!STATUSY.includes(status)) return res.status(400).json({ error: 'Nieprawidłowy status' });
  try {
    const prev = await db.query('SELECT nazwa, status FROM skladki WHERE id=$1', [req.params.id]);
    const result = await db.query(
      'UPDATE skladki SET status=$1 WHERE id=$2 RETURNING *',
      [status, req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_skladka', zasob: req.originalUrl,
      szczegoly: `${prev.rows[0]?.nazwa} | status: ${prev.rows[0]?.status} → ${status}` });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// DELETE /skladki/:id
router.delete('/:id', requireKsiegowy, requireStepUp, async (req, res) => {
  try {
    const del = await db.query('SELECT nazwa, kwota_na_osobe FROM skladki WHERE id=$1', [req.params.id]);
    await db.query('DELETE FROM skladki WHERE id=$1', [req.params.id]);
    const ds = del.rows[0];
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'delete_skladka', zasob: req.originalUrl,
      szczegoly: ds ? `${ds.nazwa} | ${parseFloat(ds.kwota_na_osobe).toFixed(2)} zł/os` : '' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// DELETE /skladki/:id/uczniowie/:uczenId — usuń ucznia ze składki
router.delete('/:id/uczniowie/:uczenId', requireKsiegowy, tylkoAktywna, async (req, res) => {
  try {
    const [s2, u2] = await Promise.all([
      db.query('SELECT nazwa FROM skladki WHERE id=$1', [req.params.id]),
      db.query('SELECT imie, nazwisko FROM ucznowie WHERE id=$1', [req.params.uczenId]),
    ]);
    await db.query(
      'DELETE FROM skladka_ucznowie WHERE skladka_id=$1 AND uczen_id=$2',
      [req.params.id, req.params.uczenId]
    );
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'remove_uczen_skladka', zasob: req.originalUrl,
      szczegoly: `${u2.rows[0]?.nazwisko} ${u2.rows[0]?.imie} ← ${s2.rows[0]?.nazwa}` });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// POST /skladki/:id/uczniowie/:uczenId — dodaj ucznia do składki
router.post('/:id/uczniowie/:uczenId', requireKsiegowy, tylkoAktywna, async (req, res) => {
  try {
    // Sprawdź czy uczeń jest aktywny
    const u = await db.query('SELECT aktywny FROM ucznowie WHERE id=$1', [req.params.uczenId]);
    if (!u.rows[0]) return res.status(404).json({ error: 'Nie znaleziono ucznia' });
    if (!u.rows[0].aktywny) return res.status(400).json({ error: 'Nie można dodać nieaktywnego ucznia do składki' });
    await db.query(
      'INSERT INTO skladka_ucznowie (skladka_id, uczen_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [req.params.id, req.params.uczenId]
    );
    const [sNazwa, uInfo] = await Promise.all([
      db.query('SELECT nazwa FROM skladki WHERE id=$1', [req.params.id]),
      db.query('SELECT imie, nazwisko FROM ucznowie WHERE id=$1', [req.params.uczenId]),
    ]);
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'add_uczen_skladka', zasob: req.originalUrl,
      szczegoly: `${uInfo.rows[0]?.nazwisko} ${uInfo.rows[0]?.imie} → ${sNazwa.rows[0]?.nazwa}` });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PATCH /skladki/kolejnosc — zapisz kolejność
router.patch('/kolejnosc', requireKsiegowy, async (req, res) => {
  const { kolejnosc } = req.body;
  if (!Array.isArray(kolejnosc)) return res.status(400).json({ error: 'Nieprawidlowe dane' });
  try {
    // Jedno zapytanie = cała kolejność zapisuje się atomowo
    await db.query(
      `UPDATE skladki s SET kolejnosc = n.k
       FROM unnest($1::uuid[], $2::int[]) AS n(id, k) WHERE s.id = n.id`,
      [kolejnosc.map(x => x.id), kolejnosc.map(x => x.kolejnosc)]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Blad serwera' });
  }
});

export default router;
