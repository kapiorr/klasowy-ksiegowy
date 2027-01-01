import { Router } from 'express';
import { validateBody } from '../validate.js';
import sharp from 'sharp';
import { validateFile, DOZWOLONE_MIME } from '../filecheck.js';
import db from '../db.js';
import { requireAuth, requireKsiegowy, requireStepUp } from '../middleware/auth.js';
import { jsonZalaczniki } from '../bodyParsers.js';
import { log, getIP } from '../logger.js';

const router = Router();

async function kompresujObrazek(dane, typ) {
  if (!typ.startsWith('image/')) return { dane, typ }; // PDF — bez zmian
  try {
    const compressed = await sharp(dane)
      .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();
    console.log(`sharp: ${dane.length} → ${compressed.length} bytes`);
    return { dane: compressed, typ: 'image/webp' };
  } catch (err) {
    console.error('sharp error:', err.message);
    return { dane, typ }; // błąd — zapisz oryginał
  }
}

// GET /wyplaty?skladka_id=xxx
router.get('/', requireAuth, async (req, res) => {
  const { skladka_id } = req.query;
  try {
    const result = await db.query(
      `SELECT w.id, w.skladka_id, w.kwota, w.opis, w.data, w.created_at,
              COALESCE(
                (SELECT json_agg(json_build_object('id', z.id, 'nazwa', z.nazwa, 'typ', z.typ, 'rozmiar', octet_length(z.dane)))
                 FROM wyplaty_zalaczniki z WHERE z.wyplata_id = w.id),
                '[]'::json
              ) AS zalaczniki
       FROM wyplaty w
       WHERE w.skladka_id=$1
       ORDER BY w.data DESC, w.created_at DESC`,
      [skladka_id]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// Sprawdza i przygotowuje załączniki PRZED jakimkolwiek zapisem do bazy.
// Zwraca { gotowe } albo { blad } z komunikatem dla użytkownika.
async function przygotujZalaczniki(zalaczniki) {
  if (!Array.isArray(zalaczniki)) return { blad: 'Nieprawidłowy format załączników' };
  const sprawdzone = zalaczniki.map(z => ({
    z, check: typeof z?.dane === 'string' && z.dane ? validateFile(z.dane, z.typ, z.nazwa) : { ok: false },
  }));
  const odrzucone = sprawdzone.filter(s => !s.check.ok).map(s => s.z?.nazwa || 'bez nazwy');
  if (odrzucone.length > 0) return { blad: `Niedozwolone lub za duże pliki: ${odrzucone.join(', ')}` };

  const gotowe = [];
  for (const { z, check } of sprawdzone) {
    const { dane, typ } = await kompresujObrazek(Buffer.from(z.dane, 'base64'), check.detectedMime);
    gotowe.push({ nazwa: z.nazwa.slice(0, 500), typ, dane });
  }
  return { gotowe };
}

async function zapiszZalaczniki(client, wyplataId, zalaczniki) {
  for (const z of zalaczniki) {
    await client.query(
      'INSERT INTO wyplaty_zalaczniki (wyplata_id, nazwa, typ, dane) VALUES ($1,$2,$3,$4)',
      [wyplataId, z.nazwa, z.typ, z.dane]
    );
  }
}

// Nagłówki HTTP nie przyjmują polskich znaków — pełna nazwa idzie w filename* (RFC 5987)
function contentDisposition(nazwa, tryb = 'inline') {
  const ascii = nazwa.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const utf8 = encodeURIComponent(nazwa.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${tryb}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

// Middleware: zmiany tylko, gdy składka wypłaty (:id) jest aktywna
async function tylkoAktywna(req, res, next) {
  const r = await db.query(
    'SELECT s.status FROM wyplaty w JOIN skladki s ON s.id = w.skladka_id WHERE w.id=$1', [req.params.id]);
  if (!r.rows[0]) return res.status(404).json({ error: 'Nie znaleziono' });
  if (r.rows[0].status !== 'aktywna') {
    return res.status(400).json({ error: 'Składka nie jest aktywna — zmiany są zablokowane' });
  }
  next();
}

// POST /wyplaty
router.post('/', requireKsiegowy, jsonZalaczniki, validateBody({
  skladka_id: { type: 'string', required: true },
  kwota: { type: 'number', required: true, min: 0.01, max: 99999 },
  opis: { type: 'string', required: true, max: 500 },
}), async (req, res) => {
  const { skladka_id, kwota, opis, data, zalaczniki = [] } = req.body;
  const client = await db.connect();
  try {
    const s = await db.query('SELECT status FROM skladki WHERE id=$1', [skladka_id]);
    if (s.rows[0]?.status !== 'aktywna') {
      return res.status(400).json({ error: 'Nie można dodać wypłaty do nieaktywnej składki' });
    }

    const { gotowe, blad } = await przygotujZalaczniki(zalaczniki);
    if (blad) return res.status(400).json({ error: blad });

    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO wyplaty (skladka_id, kwota, opis, data)
       VALUES ($1,$2,$3,$4)
       RETURNING id, skladka_id, kwota, opis, data, created_at`,
      [skladka_id, kwota, opis.trim(), data || new Date().toISOString().split('T')[0]]
    );
    const wyplata = result.rows[0];

    await zapiszZalaczniki(client, wyplata.id, gotowe);
    await client.query('COMMIT');
    const nazwyZalacznikow = gotowe.map(z => z.nazwa);

    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'add_wyplata', zasob: req.originalUrl,
      szczegoly: `${opis} | ${parseFloat(kwota).toFixed(2)} zł${nazwyZalacznikow.length ? ' | 📎 ' + nazwyZalacznikow.join(', ') : ''}` });
    res.status(201).json({ ...wyplata, zalaczniki: nazwyZalacznikow.map(n => ({ nazwa: n })) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  } finally {
    client.release();
  }
});

// GET /wyplaty/:id/zalacznik/:zid
router.get('/:id/zalacznik/:zid', requireAuth, async (req, res) => {
  try {
    const { rola, uczen_id } = req.user;
    const widziWszystko = ['admin', 'ksiegowy', 'podglad_pelny'].includes(rola);

    let result;
    if (widziWszystko) {
      // Admin/Ksiegowy/PodgladPelny — dostęp do wszystkich załączników
      result = await db.query(
        'SELECT z.nazwa, z.dane, z.typ FROM wyplaty_zalaczniki z WHERE z.id=$1 AND z.wyplata_id=$2',
        [req.params.zid, req.params.id]
      );
    } else {
      // Podglad — tylko składki do których przypisany uczeń należy
      if (!uczen_id) return res.status(403).json({ error: 'Brak uprawnień' });
      result = await db.query(
        `SELECT z.nazwa, z.dane, z.typ
         FROM wyplaty_zalaczniki z
         JOIN wyplaty w ON w.id = z.wyplata_id
         JOIN skladka_ucznowie su ON su.skladka_id = w.skladka_id AND su.uczen_id = $3
         WHERE z.id=$1 AND z.wyplata_id=$2`,
        [req.params.zid, req.params.id, uczen_id]
      );
    }

    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: 'Brak załącznika' });
    // Serwujemy tylko znane typy (obrazy/PDF); wszystko inne jako pobranie binarne
    const bezpieczny = DOZWOLONE_MIME.has(row.typ);
    res.setHeader('Content-Type', bezpieczny ? row.typ : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', contentDisposition(row.nazwa, bezpieczny ? 'inline' : 'attachment'));
    res.send(row.dane);
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// DELETE /wyplaty/:id/zalacznik/:zid
router.delete('/:id/zalacznik/:zid', requireKsiegowy, requireStepUp, tylkoAktywna, async (req, res) => {
  try {
    const r = await db.query('DELETE FROM wyplaty_zalaczniki WHERE id=$1 AND wyplata_id=$2 RETURNING nazwa',
      [req.params.zid, req.params.id]);
    if (r.rows[0]) {
      await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'delete_zalacznik', zasob: req.originalUrl,
        szczegoly: `Usunięto załącznik: ${r.rows[0].nazwa}` });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// PUT /wyplaty/:id — edycja wypłaty
router.put('/:id', requireKsiegowy, jsonZalaczniki, validateBody({
  kwota: { type: 'number', required: true, min: 0.01, max: 99999 },
  opis: { type: 'string', required: true, max: 500 },
  data: { type: 'string', max: 40 },
}), tylkoAktywna, async (req, res) => {
  const { kwota, opis, data, zalaczniki = [] } = req.body;
  const client = await db.connect();
  try {
    const { gotowe, blad } = await przygotujZalaczniki(zalaczniki);
    if (blad) return res.status(400).json({ error: blad });

    const stara = await db.query('SELECT kwota, opis, data FROM wyplaty WHERE id=$1', [req.params.id]);
    const stareRow = stara.rows[0];

    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE wyplaty SET kwota=$1, opis=$2, data=COALESCE($3, data)
       WHERE id=$4
       RETURNING id, skladka_id, kwota, opis, data, created_at`,
      [kwota, opis.trim(), data || null, req.params.id]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Nie znaleziono' });
    }
    await zapiszZalaczniki(client, req.params.id, gotowe);
    await client.query('COMMIT');
    const nazwyNowych = gotowe.map(z => z.nazwa);

    const zmiany = [];
    if (stareRow) {
      if (parseFloat(stareRow.kwota).toFixed(2) !== parseFloat(kwota).toFixed(2))
        zmiany.push(`kwota: ${parseFloat(stareRow.kwota).toFixed(2)} → ${parseFloat(kwota).toFixed(2)} zł`);
      if (stareRow.opis !== opis.trim())
        zmiany.push(`opis: "${stareRow.opis}" → "${opis.trim()}"`);
      const staraData = stareRow.data ? new Date(stareRow.data).toLocaleDateString('pl-PL') : '?';
      const nowaData = data ? new Date(data).toLocaleDateString('pl-PL') : staraData;
      if (staraData !== nowaData) zmiany.push(`data: ${staraData} → ${nowaData}`);
      if (nazwyNowych.length) zmiany.push(`dodano pliki: ${nazwyNowych.join(', ')}`);
    }
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'edit_wyplata', zasob: req.originalUrl,
      szczegoly: `${opis.trim()} | ${zmiany.length ? zmiany.join(', ') : 'bez zmian'}` });

    // Pobierz aktualne załączniki
    const zals = await db.query('SELECT id, nazwa, typ, octet_length(dane) AS rozmiar FROM wyplaty_zalaczniki WHERE wyplata_id=$1', [req.params.id]);
    res.json({ ...result.rows[0], zalaczniki: zals.rows });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  } finally {
    client.release();
  }
});

// DELETE /wyplaty/:id
router.delete('/:id', requireKsiegowy, requireStepUp, tylkoAktywna, async (req, res) => {
  try {
    const delW = await db.query('SELECT opis, kwota FROM wyplaty WHERE id=$1', [req.params.id]);
    await db.query('DELETE FROM wyplaty WHERE id=$1', [req.params.id]);
    await log({ uzytkownik_id: req.user.id, ip: getIP(req), akcja: 'delete_wyplata', zasob: req.originalUrl,
      szczegoly: delW.rows[0] ? `${delW.rows[0].opis} | ${parseFloat(delW.rows[0].kwota).toFixed(2)} zł` : '' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

export default router;
