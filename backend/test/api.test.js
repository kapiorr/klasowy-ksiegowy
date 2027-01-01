import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { generateSync } from 'otplib';
import db from '../src/db.js';
import { hashHaslo, encryptMfaSecret, hashBackupCode } from '../src/crypto.js';
import { encryptField, decryptField, hmacField } from '../src/fieldCrypto.js';
import { migrujDaneKontaktowe } from '../src/index.js';
import { runBackup } from '../src/scheduler.js';
import { dozwolonyEndpoint } from '../src/pushSender.js';
import { adminowieDoPowiadomienia } from '../src/routes/powiadomienia.js';
import { odpowiedzDlaTestu } from '../src/captcha.js';

const HASLO = 'Test-Haslo-123!';
const SEKRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
let hash, admin, ksiegowy, rodzic, ala, bob, skladka;

let nrIp = 1;
const noweIp = () => `8.8.${nrIp >> 8}.${nrIp++ & 255}`; // osobne IP = osobne limity
async function api(metoda, sciezka, { token, body, stepUp, ip = noweIp() } = {}) {
  const r = await fetch('http://127.0.0.1:3999/api' + sciezka, {
    method: metoda,
    headers: {
      'content-type': 'application/json', 'x-forwarded-for': ip, 'cf-connecting-ip': ip,
      ...(token && { authorization: `Bearer ${token}` }),
      ...(stepUp && { cookie: `step_up=${jwt.sign({ id: stepUp, purpose: 'step-up' }, process.env.JWT_SECRET)}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const tekst = await r.text();
  let json;
  try { json = JSON.parse(tekst); } catch { json = tekst; }
  return { status: r.status, json, headers: r.headers };
}
const sql = async (q, p) => (await db.query(q, p)).rows;
async function konto(login, rola, uczenId = null) {
  const [{ id }] = await sql(
    `INSERT INTO uzytkownicy (login, haslo_hash, rola, uczen_id, email_enc, email_hmac, telefon_enc, hibp_sprawdzono_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) RETURNING id`,
    [login, hash, rola, uczenId, encryptField(`${login}@x.pl`), hmacField(`${login}@x.pl`), encryptField('500 600 700')]);
  return { id, token: jwt.sign({ id, login, rola, uczen_id: uczenId }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
}
const zaloguj = (login, haslo = HASLO, reszta = {}, ip) => api('POST', '/auth/login', { body: { login, haslo, ...reszta }, ip });
const pdf = Buffer.from('%PDF-1.4').toString('base64');
// Rozwiązane zadanie CAPTCHA (odpowiedź bierzemy z pamięci serwera — ten sam proces)
async function captcha() {
  const r = await fetch('http://127.0.0.1:3999/api/captcha/image');
  const t = r.headers.get('x-captcha-token');
  await r.arrayBuffer();
  return { captcha_token: t, captcha_answer: String(odpowiedzDlaTestu(t)) };
}

before(async () => {
  hash = await hashHaslo(HASLO);
  [ala] = await sql(`INSERT INTO ucznowie (imie, nazwisko) VALUES ('Ala','Adamska') RETURNING id`);
  [bob] = await sql(`INSERT INTO ucznowie (imie, nazwisko) VALUES ('Bob','Bobek') RETURNING id`);
  [skladka] = await sql(`INSERT INTO skladki (nazwa, kwota_na_osobe) VALUES ('Wycieczka', 10) RETURNING id`);
  for (const u of [ala, bob]) await sql('INSERT INTO skladka_ucznowie VALUES ($1,$2)', [skladka.id, u.id]);
  admin = await konto('szef', 'admin');
  ksiegowy = await konto('kasia', 'ksiegowy');
  rodzic = await konto('rodzic', 'podglad', ala.id);
});
after(() => setTimeout(() => process.exit(), 100).unref());

// ── Uprawnienia ──────────────────────────────────────────────────────────────
test('rejestracja publiczna nie istnieje', async () => {
  const r = await api('POST', '/auth/rejestracja', { token: ksiegowy.token, body: { login: 'x', haslo: HASLO, rola: 'admin' } });
  assert.equal(r.status, 404);
});

test('token usuniętego admina i księgowy nie tworzą kont', async () => {
  const byly = await konto('byly', 'admin');
  await sql('DELETE FROM uzytkownicy WHERE id=$1', [byly.id]);
  const body = { login: 'tylne', haslo: HASLO, rola: 'ksiegowy' };
  assert.equal((await api('POST', '/uzytkownicy', { token: byly.token, body })).status, 401);
  assert.equal((await api('POST', '/uzytkownicy', { token: ksiegowy.token, body })).status, 403);
});

test('admin tworzy konto; nowy admin wymaga step-up', async () => {
  const bezStepUp = await api('POST', '/uzytkownicy', { token: admin.token, body: { login: 'nowa', haslo: HASLO, rola: 'ksiegowy', email: 'nowa@x.pl', telefon: '+48 500 600 701' } });
  assert.equal(bezStepUp.json.step_up_required, true);
  const r = await api('POST', '/uzytkownicy', { token: admin.token, stepUp: admin.id, body: { login: 'nowa', haslo: HASLO, rola: 'ksiegowy', email: 'nowa@x.pl', telefon: '+48 500 600 701' } });
  assert.equal(r.status, 201);
  assert.equal(r.json.telefon, '500 600 701');
  assert.equal('email_enc' in r.json, false);
  const a = await api('POST', '/uzytkownicy', { token: admin.token, body: { login: 'nadmin', haslo: HASLO, rola: 'admin' } });
  assert.equal(a.json.step_up_required, true);
});

test('rodzic widzi tylko wpłaty swojego dziecka i ogólne', async () => {
  await sql(`INSERT INTO wplaty (skladka_id, uczen_id, kwota) VALUES ($1,$2,1),($1,$3,2),($1,NULL,3)`, [skladka.id, ala.id, bob.id]);
  const r = await api('GET', `/wplaty?skladka_id=${skladka.id}`, { token: rodzic.token });
  assert.deepEqual(r.json.map(w => Number(w.kwota)).sort(), [1, 3]);
  const k = await api('GET', `/wplaty?skladka_id=${skladka.id}`, { token: ksiegowy.token });
  assert.equal(k.json.length, 3);
});

test('honeypot: blokada publicznego IP, opóźnienie (tarpit), prywatne IP bez blokady', async () => {
  process.env.HONEYPOT_TARPIT_MS = '300';
  try {
    const ip = noweIp();
    let t = Date.now();
    let r = await api('POST', '/auth/register', { ip, body: {} });
    assert.equal(r.status, 403);
    assert.ok(Date.now() - t >= 140, 'honeypot powinien odpowiadać z opóźnieniem');
    assert.equal((await sql(`SELECT 1 FROM blokady WHERE typ='ip' AND wartosc=$1`, [ip])).length, 1);
    assert.equal((await sql(`SELECT 1 FROM logi WHERE akcja='honeypot' AND ip=$1`, [ip])).length, 1);
    // zablokowany bot dalej pytający o pułapkę też czeka, ale prawdziwe trasy odrzucane są od razu
    t = Date.now();
    r = await api('GET', '/swagger.json', { ip });
    assert.equal(r.status, 403); assert.equal(r.json.blocked, true);
    assert.ok(Date.now() - t >= 140);
    t = Date.now();
    r = await api('GET', '/info', { ip });
    assert.equal(r.json.blocked, true);
    assert.ok(Date.now() - t < 140, 'zablokowane IP na zwykłej trasie nie jest spowalniane');
    // adres prywatny: log tak, blokada nie
    const prywatne = '10.9.8.7';
    assert.equal((await api('GET', '/accounts', { ip: prywatne })).status, 403);
    assert.equal((await sql(`SELECT 1 FROM blokady WHERE wartosc=$1`, [prywatne])).length, 0);
    assert.equal((await sql(`SELECT 1 FROM logi WHERE akcja='honeypot' AND ip=$1`, [prywatne])).length, 1);
  } finally { delete process.env.HONEYPOT_TARPIT_MS; }
});

test('rodzic dostaje z listy uczniów tylko własne dziecko', async () => {
  const r = await api('GET', '/ucznowie?wszyscy=1', { token: rodzic.token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map(u => u.id), [ala.id]);
  assert.ok((await api('GET', '/ucznowie', { token: ksiegowy.token })).json.length >= 2);
});

test('zmiana ucznia działa od razu mimo starego tokenu', async () => {
  const p = await konto('przepiety', 'podglad', ala.id);
  await sql('UPDATE uzytkownicy SET uczen_id=$1 WHERE id=$2', [bob.id, p.id]);
  assert.deepEqual((await api('GET', '/wplaty/moje', { token: p.token })).json.map(w => Number(w.kwota)), [2]);
});

test('wymuszone MFA blokuje API do czasu konfiguracji', async () => {
  const u = await konto('bezmfa', 'ksiegowy');
  await sql('UPDATE uzytkownicy SET mfa_wymuszone=TRUE WHERE id=$1', [u.id]);
  const r = await api('GET', '/uzytkownicy', { token: u.token });
  assert.deepEqual([r.status, r.json.mfa_setup_required], [403, true]);
  const s = await api('POST', '/auth/mfa/setup', { token: u.token });
  assert.equal(s.status, 200);
  const kod = generateSync({ secret: s.json.secret });
  assert.equal((await api('POST', '/auth/mfa/aktywuj', { token: u.token, body: { kod } })).status, 200);
  assert.equal((await api('GET', '/uzytkownicy', { token: u.token })).status, 200);
  assert.equal((await api('POST', '/auth/mfa/setup', { token: u.token })).status, 400); // nie nadpisuje sekretu
});

// ── Logowanie ────────────────────────────────────────────────────────────────
test('blokada pary login|IP wygasa; po 3 błędach wymagana CAPTCHA, a ofiara z innego IP nie jest blokowana', async () => {
  await konto('ofiara', 'ksiegowy');
  const ip = noweIp();
  for (let i = 0; i < 3; i++) assert.equal((await zaloguj('ofiara', 'zle', {}, ip)).status, 401);
  const bez = await zaloguj('ofiara', 'zle', {}, ip);
  assert.equal(bez.status, 428);
  assert.equal(bez.json.captcha_required, true);
  // błędna CAPTCHA nie liczy się jako nieudane logowanie
  assert.equal((await zaloguj('ofiara', HASLO, { captcha_token: 'x', captcha_answer: '1' }, ip)).status, 428);
  for (let i = 0; i < 2; i++) assert.equal((await zaloguj('ofiara', 'zle', await captcha(), ip)).status, 401);
  // 5 błędów: blokada pary login|IP i samego IP (middleware blokad odpowiada 403 jeszcze przed logowaniem)
  assert.equal((await zaloguj('ofiara', HASLO, await captcha(), ip)).status, 403);
  assert.equal((await sql(`SELECT 1 FROM blokady WHERE typ='login' AND wartosc=$1`, [`ofiara|${ip}`])).length, 1);
  // właściciel konta z innego adresu: tylko CAPTCHA, bez blokady
  assert.equal((await zaloguj('ofiara', HASLO, await captcha())).status, 200);
  await sql(`DELETE FROM blokady WHERE wartosc LIKE 'ofiara|%' OR wartosc=$1`, [ip]);
  await sql(`DELETE FROM logi WHERE login_proba='ofiara'`);
  assert.equal((await zaloguj('ofiara', HASLO, {}, ip)).status, 200);
});

test('rozproszony atak (20 błędów z różnych IP) blokuje login', async () => {
  await konto('rozproszony', 'ksiegowy');
  await sql(`INSERT INTO logi (akcja, login_proba, ip, sukces) SELECT 'login_fail', 'rozproszony', '9.9.' || g || '.1', false FROM generate_series(1, 19) g`);
  assert.equal((await zaloguj('rozproszony', 'zle', await captcha())).status, 401);
  assert.equal((await zaloguj('rozproszony', HASLO, await captcha())).status, 429);
});

test('pisownia emaila nie omija licznika, równoległość też nie', async () => {
  await konto('celina', 'ksiegowy');
  const ip = noweIp();
  const maile = ['celina@x.pl', 'Celina@x.pl', 'cElina@x.pl', 'ceLina@x.pl', 'CELINA@x.pl', 'celinA@x.pl', 'celina'];
  const statusy = (await Promise.all(maile.map(m => zaloguj(m, 'zle', {}, ip)))).map(r => r.status);
  assert.equal(statusy.filter(s => s === 401).length, 3);
  assert.equal(statusy.filter(s => s === 428).length, 4);
});

test('kod MFA jako liczba liczy się jak błędna próba', async () => {
  const u = await konto('zmfa', 'ksiegowy');
  await sql('UPDATE uzytkownicy SET mfa_enabled=TRUE, mfa_secret=$1, mfa_backup_codes=$2 WHERE id=$3',
    [encryptMfaSecret(SEKRET), [await hashBackupCode('AABBCCDD')], u.id]);
  const ip = noweIp();
  for (let i = 0; i < 3; i++) assert.equal((await zaloguj('zmfa', HASLO, { mfa_kod: 111111 }, ip)).status, 401);
  for (let i = 0; i < 2; i++) assert.equal((await zaloguj('zmfa', HASLO, { mfa_kod: 111111, ...await captcha() }, ip)).status, 401);
  assert.equal((await zaloguj('zmfa', HASLO, { mfa_kod: 111111, ...await captcha() }, ip)).status, 403);
  assert.equal((await sql(`SELECT 1 FROM blokady WHERE typ='login' AND wartosc=$1`, [`zmfa|${ip}`])).length, 1);
});

test('kod zapasowy działa dokładnie raz, także równolegle', async () => {
  const u = await konto('zapas', 'ksiegowy');
  await sql('UPDATE uzytkownicy SET mfa_enabled=TRUE, mfa_secret=$1, mfa_backup_codes=$2 WHERE id=$3',
    [encryptMfaSecret(SEKRET), [await hashBackupCode('AABBCCDD')], u.id]);
  const r = await Promise.all([1, 2, 3].map(() => zaloguj('zapas', HASLO, { mfa_kod: 'aabbccdd' })));
  assert.equal(r.filter(x => x.json.token).length, 1);
});

test('wymuszona zmiana hasła: pełny przebieg', async () => {
  const u = await konto('wymus', 'podglad_pelny');
  await sql('UPDATE uzytkownicy SET force_password_change=TRUE WHERE id=$1', [u.id]);
  const l = await zaloguj('wymus');
  assert.equal(l.json.password_change_required, true);
  assert.equal(l.json.token, undefined);
  const { zmiana_token } = l.json;
  assert.equal((await api('GET', '/skladki', { token: zmiana_token })).status, 401); // to nie sesja
  const zmien = nowe_haslo => api('POST', '/auth/wymuszona-zmiana-hasla', { body: { nowe_haslo, zmiana_token } });
  assert.equal((await zmien('slabe')).status, 400);
  assert.equal((await zmien('Nowe-Haslo-456!')).status, 200);
  assert.equal((await zmien('Inne-Haslo-789!')).status, 400); // jednorazowo
  assert.ok((await zaloguj('wymus', 'Nowe-Haslo-456!')).json.token);
});

test('zmiana hasła: siła, stare sesje wygasają, bieżąca trwa', async () => {
  const u = await konto('zmienia', 'ksiegowy');
  const stary = jwt.sign({ id: u.id, iat: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const zmien = (stare_haslo, nowe_haslo) => api('POST', '/auth/zmien-haslo', { token: stary, body: { stare_haslo, nowe_haslo } });
  assert.equal((await zmien('zle', 'Nowe-Haslo-456!')).status, 400);
  assert.equal((await zmien(HASLO, 'dlugiealeslabe')).status, 400);
  const r = await zmien(HASLO, 'Nowe-Haslo-456!');
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/skladki', { token: stary })).status, 401);
  assert.equal((await api('GET', '/skladki', { token: r.json.token })).status, 200);
});

test('wylogowanie unieważnia token', async () => {
  await konto('wychodzi', 'ksiegowy');
  const { token } = (await zaloguj('wychodzi')).json;
  assert.equal((await api('GET', '/skladki', { token })).status, 200);
  await api('POST', '/auth/logout', { token });
  assert.equal((await api('GET', '/skladki', { token })).status, 401);
});

test('token resetu hasła jest jednorazowy', async () => {
  const u = await konto('reset', 'ksiegowy');
  const { generateResetToken } = await import('../src/crypto.js');
  const t = generateResetToken();
  await sql(`INSERT INTO tokeny_reset (uzytkownik_id, token_hash, wygasa_o) VALUES ($1,$2,NOW()+INTERVAL '1 hour')`, [u.id, t.hash]);
  const r = await Promise.all(['Nowe-Haslo-111!', 'Nowe-Haslo-222!'].map(nowe_haslo =>
    api('POST', '/auth/reset-hasla/ustaw', { body: { token: t.raw, nowe_haslo } })));
  assert.deepEqual(r.map(x => x.status).sort(), [200, 400]);
});

test('CAPTCHA nie zdradza odpowiedzi', async () => {
  const token = (await api('GET', '/captcha/image')).headers.get('x-captcha-token');
  assert.match(token, /^[0-9a-f-]{36}$/);
});

// ── Użytkownicy ──────────────────────────────────────────────────────────────
test('import CSV: duplikat nie cofa pozostałych wierszy', async () => {
  const csv = `csv1;${HASLO};ksiegowy\nkasia;${HASLO};ksiegowy\ncsv2;${HASLO};ksiegowy`;
  const r = await api('POST', '/uzytkownicy/import-csv', { token: admin.token, stepUp: admin.id, body: { csv } });
  assert.deepEqual([r.json.dodano, r.json.pominieto], [2, 1]);
  assert.equal((await sql(`SELECT 1 FROM uzytkownicy WHERE login LIKE 'csv%'`)).length, 2);
});

test('edycja użytkownika: brakujące pola zostają, email wymaga step-up, zajęty daje 409', async () => {
  const u = await konto('edytowany', 'ksiegowy');
  const patch = (body, stepUp) => api('PATCH', `/uzytkownicy/${u.id}`, { token: admin.token, stepUp, body });
  assert.equal((await patch({ imie: 'Jan' })).json.email, 'edytowany@x.pl');
  assert.equal((await patch({ email: 'inny@x.pl' })).json.step_up_required, true);
  assert.equal((await patch({ email: 'inny@x.pl' }, admin.id)).json.email, 'inny@x.pl');
  assert.equal((await patch({ email: 'KASIA@x.pl' }, admin.id)).status, 409);
});

test('/me zwraca telefon', async () => {
  assert.equal((await api('GET', '/uzytkownicy/me', { token: rodzic.token })).json.telefon, '500 600 700');
});

test('nieudana wysyłka zaproszenia nie kasuje hasła', async () => {
  const u = await konto('zapraszany', 'ksiegowy');
  const r = await api('POST', `/uzytkownicy/${u.id}/wyslij-zaproszenie`, { token: admin.token, stepUp: admin.id, body: {} });
  assert.equal(r.status, 500);
  assert.ok((await zaloguj('zapraszany')).json.token);
});

// ── Składki, wpłaty, wypłaty ─────────────────────────────────────────────────
test('odrzucony załącznik nie zostawia wypłaty', async () => {
  const body = { skladka_id: skladka.id, kwota: 7, opis: 'zly plik', zalaczniki: [{ nazwa: 'a.exe', typ: 'x', dane: 'TVqQ' }] };
  assert.equal((await api('POST', '/wyplaty', { token: ksiegowy.token, body })).status, 400);
  assert.equal((await sql(`SELECT 1 FROM wyplaty WHERE opis='zly plik'`)).length, 0);
});

test('załącznik z polskimi znakami w nazwie da się pobrać', async () => {
  const body = { skladka_id: skladka.id, kwota: 1, opis: 'opłata', zalaczniki: [{ nazwa: 'opłata "maj".pdf', typ: 'application/pdf', dane: pdf }] };
  const w = await api('POST', '/wyplaty', { token: ksiegowy.token, body });
  const [z] = await sql('SELECT id FROM wyplaty_zalaczniki WHERE wyplata_id=$1', [w.json.id]);
  const r = await api('GET', `/wyplaty/${w.json.id}/zalacznik/${z.id}`, { token: ksiegowy.token });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /filename\*=UTF-8''op%C5%82ata/);
});

test('walidacja kwot i blokada zmian poza aktywną składką', async () => {
  const [s] = await sql(`INSERT INTO skladki (nazwa, kwota_na_osobe) VALUES ('Archiwum', 10) RETURNING id`);
  await sql('INSERT INTO skladka_ucznowie VALUES ($1,$2)', [s.id, ala.id]);
  const token = ksiegowy.token;
  const w = await api('POST', '/wplaty', { token, body: { skladka_id: s.id, uczen_id: ala.id, kwota: 5, notatka: 'n' } });
  assert.equal(w.status, 201);
  assert.equal((await api('POST', '/wplaty', { token, body: { skladka_id: s.id, uczen_id: bob.id, kwota: 5 } })).status, 400);
  const put = body => api('PUT', `/wplaty/${w.json.id}`, { token, body });
  assert.equal((await put({ kwota: -500 })).status, 400);
  assert.equal((await put({ kwota: '12abc' })).status, 400);
  const ok = await put({ kwota: 6 });
  assert.deepEqual([ok.status, ok.json.kwota, ok.json.notatka], [200, '6.00', 'n']);
  for (const status of ['wstrzymana', 'zakonczona']) {
    assert.equal((await api('PATCH', `/skladki/${s.id}/status`, { token, body: { status } })).status, 200);
    assert.equal((await put({ kwota: 7 })).status, 400);
    assert.equal((await api('DELETE', `/wplaty/${w.json.id}`, { token })).status, 400);
  }
});

test('nowy uczeń trafia tylko do aktywnych składek', async () => {
  const r = await api('POST', '/ucznowie', { token: ksiegowy.token, body: { imie: 'Nowy', nazwisko: 'Uczen' } });
  const rows = await sql('SELECT s.status FROM skladka_ucznowie su JOIN skladki s ON s.id=su.skladka_id WHERE su.uczen_id=$1', [r.json.id]);
  assert.ok(rows.length > 0 && rows.every(x => x.status === 'aktywna'));
  const c = await api('POST', '/ucznowie/import-csv', { token: ksiegowy.token, body: { csv: 'imie;nazwisko\nEwa;E\nJan;J' } });
  assert.equal(c.json.dodano, 2);
});

test('kolejność składek zapisuje się jednym żądaniem', async () => {
  const ids = (await sql('SELECT id FROM skladki')).map(s => s.id);
  const r = await api('PATCH', '/skladki/kolejnosc', { token: ksiegowy.token, body: { kolejnosc: ids.map((id, i) => ({ id, kolejnosc: 10 - i })) } });
  assert.equal(r.status, 200);
  assert.equal((await sql('SELECT kolejnosc FROM skladki WHERE id=$1', [ids[0]]))[0].kolejnosc, 10);
});

test('raporty PDF się generują', async () => {
  for (const s of ['/raport/pdf', `/raport/skladka/${skladka.id}`]) {
    const r = await api('GET', s, { token: ksiegowy.token });
    assert.equal(r.status, 200, s);
    assert.match(r.headers.get('content-type'), /pdf/);
    assert.ok(r.json.startsWith('%PDF') && r.json.trimEnd().endsWith('%%EOF'), s);
  }
});

// ── Push, alerty, dane kontaktowe ────────────────────────────────────────────
test('push: tylko znane serwery, jedna przeglądarka = ostatni użytkownik', async () => {
  for (const zly of ['https://127.0.0.1/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.pl/x', 'https://fcm.googleapis.com:8443/x']) {
    assert.equal(dozwolonyEndpoint(zly), false, zly);
  }
  const body = { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'a', auth: 'b' } } };
  for (const u of [ksiegowy, rodzic]) assert.equal((await api('POST', '/push/subscribe', { token: u.token, body })).status, 200);
  assert.deepEqual((await sql('SELECT uzytkownik_id FROM push_subscriptions')).map(r => r.uzytkownik_id), [rodzic.id]);
});

test('admin bez emaila w profilu nie wycisza alertów', async () => {
  assert.ok((await adminowieDoPowiadomienia('login_blocked')).length > 0);
});

test('dane kontaktowe: zapis bez klucza i migracja starych kolumn', async () => {
  const klucz = process.env.DATA_ENCRYPTION_KEY;
  const u = await konto('stary', 'ksiegowy');
  try {
    delete process.env.DATA_ENCRYPTION_KEY;
    assert.equal(decryptField(encryptField('a@b.pl')), 'a@b.pl');
    await sql('UPDATE uzytkownicy SET email_enc=$1, email_hmac=$2 WHERE id=$3', [encryptField('jawny@x.pl'), hmacField('jawny@x.pl'), u.id]);
  } finally { process.env.DATA_ENCRYPTION_KEY = klucz; }
  await sql('ALTER TABLE uzytkownicy ADD COLUMN email VARCHAR(200), ADD COLUMN telefon VARCHAR(30)');
  const l = await konto('legacy', 'ksiegowy');
  await sql(`UPDATE uzytkownicy SET email='leg@x.pl', telefon='111 222 333', email_enc=NULL, email_hmac=NULL, telefon_enc=NULL WHERE id=$1`, [l.id]);
  await migrujDaneKontaktowe(db);
  const [a] = await sql('SELECT * FROM uzytkownicy WHERE id=$1', [u.id]);
  const [b] = await sql('SELECT * FROM uzytkownicy WHERE id=$1', [l.id]);
  assert.ok(!a.email_enc.startsWith('plain:'));
  assert.deepEqual([decryptField(a.email_enc), a.email_hmac], ['jawny@x.pl', hmacField('jawny@x.pl')]);
  assert.deepEqual([decryptField(b.email_enc), decryptField(b.telefon_enc), b.email, b.telefon], ['leg@x.pl', '111 222 333', null, null]);
});


// ── Przegląd bezpieczeństwa (paczki A i B) ───────────────────────────────────
test('eksporty danych wymagają step-up i zostawiają ślad w logach; CSV jest cytowany', async () => {
  await sql(`INSERT INTO ucznowie (imie, nazwisko) VALUES ('X','=1+1;Y')`);
  for (const sciezka of ['/ucznowie/export-csv', '/uzytkownicy/export-csv', '/logi/export']) {
    const token = sciezka.startsWith('/ucznowie') ? ksiegowy.token : admin.token;
    const bez = await api('GET', sciezka, { token });
    assert.equal(bez.json.step_up_required, true, sciezka);
    const z = await api('GET', sciezka, { token, stepUp: token === admin.token ? admin.id : ksiegowy.id });
    assert.equal(z.status, 200, sciezka);
    if (sciezka.startsWith('/ucznowie')) assert.ok(z.json.includes(`"X";"'=1+1;Y"`), z.json);
  }
  for (const akcja of ['eksport_ucznowie', 'eksport_uzytkownicy', 'eksport_logi']) {
    assert.ok((await sql('SELECT 1 FROM logi WHERE akcja=$1', [akcja])).length >= 1, akcja);
  }
});

test('usuwanie wypłaty i załącznika wymaga step-up; załącznik o groźnym typie nie jest serwowany inline', async () => {
  const [sk] = await sql(`INSERT INTO skladki (nazwa, kwota_na_osobe) VALUES ('Przeglad', 1) RETURNING id`);
  const [w] = await sql(`INSERT INTO wyplaty (skladka_id, kwota, opis) VALUES ($1, 5, 'do usuniecia') RETURNING id`, [sk.id]);
  const [z] = await sql(`INSERT INTO wyplaty_zalaczniki (wyplata_id, nazwa, typ, dane) VALUES ($1,'x.html','text/html',$2) RETURNING id`, [w.id, Buffer.from('<script>alert(1)</script>')]);
  const r = await api('GET', `/wyplaty/${w.id}/zalacznik/${z.id}`, { token: ksiegowy.token });
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  assert.match(r.headers.get('content-disposition'), /^attachment/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const opt = { token: ksiegowy.token };
  assert.equal((await api('DELETE', `/wyplaty/${w.id}/zalacznik/${z.id}`, opt)).json.step_up_required, true);
  assert.equal((await api('DELETE', `/wyplaty/${w.id}`, opt)).json.step_up_required, true);
  assert.equal((await api('DELETE', `/wyplaty/${w.id}/zalacznik/${z.id}`, { ...opt, stepUp: ksiegowy.id })).status, 200);
  assert.equal((await sql(`SELECT 1 FROM logi WHERE akcja='delete_zalacznik'`)).length >= 1, true);
  assert.equal((await api('DELETE', `/wyplaty/${w.id}`, { ...opt, stepUp: ksiegowy.id })).status, 200);
});

test('wymuszenie zmiany hasła kończy sesje, a reset przez link ujawnia się dopiero po poprawnym haśle', async () => {
  const u = await konto('wymuszony', 'ksiegowy');
  const r = await api('PATCH', `/uzytkownicy/${u.id}/wymus-zmiane-hasla`, { token: admin.token });
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/uzytkownicy/me', { token: u.token })).status, 401);
  assert.equal((await sql(`SELECT 1 FROM logi WHERE akcja='wymus_zmiane_hasla'`)).length >= 1, true);

  const v = await konto('oczekujacy', 'ksiegowy');
  await sql('UPDATE uzytkownicy SET awaiting_password_reset=TRUE WHERE id=$1', [v.id]);
  const zle = await zaloguj('oczekujacy', 'Zle-Haslo-999!');
  assert.equal(zle.status, 401);
  assert.equal(zle.json.awaiting_reset, undefined);
  const dobre = await zaloguj('oczekujacy');
  assert.equal(dobre.status, 403);
  assert.equal(dobre.json.awaiting_reset, true);
});

test('zwykłe żądania mają mały limit body; wypłaty z załącznikami większy, ale dopiero po autoryzacji', async () => {
  const duze = 'a'.repeat(200 * 1024);
  assert.equal((await api('POST', '/wplaty', { token: ksiegowy.token, body: { x: duze } })).status, 413);
  // bez tokenu duże body wypłaty nie jest w ogóle parsowane
  assert.equal((await api('POST', '/wyplaty', { body: { x: duze } })).status, 401);
  const r = await api('POST', '/wyplaty', { token: ksiegowy.token, body: { skladka_id: skladka.id, kwota: 1, opis: 'duze', zalaczniki: [{ nazwa: 'a.pdf', typ: 'application/pdf', dane: pdf }], x: duze } });
  assert.equal(r.status, 201);
});

test('alert o nieudanym backupie jest zapisany w ustawieniach powiadomień', async () => {
  const r = await api('GET', '/powiadomienia/admin', { token: admin.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.backup_blad, true);
});

// ── Backup (na końcu — odtworzenie zastępuje dane) ───────────────────────────
test('retencja liczy dni, a błąd backupu jest zgłaszany', async () => {
  const dir = process.env.BACKUP_DIR;
  for (let d = 10; d < 20; d++) fs.writeFileSync(`${dir}/backup-daily-2026-01-${d}_x.json`, '{}');
  for (let i = 0; i < 9; i++) fs.writeFileSync(`${dir}/backup-daily-2026-01-20_${i}.json`, '{}');
  await runBackup(new Date('2026-01-21T12:00:00')); // środa = backup dzienny
  const dni = new Set(fs.readdirSync(dir).map(f => f.slice(13, 23)));
  assert.equal(dni.size, 7);
  assert.ok(dni.has('2026-01-15') && dni.has('2026-01-21'));
  const wyniki = await Promise.allSettled([runBackup(), runBackup()]);
  assert.equal(wyniki[1].status, 'rejected');
});

test('eksport i import pojedynczej składki', async () => {
  const opt = { token: admin.token, stepUp: admin.id };
  const e = await api('GET', `/backup/skladka/${skladka.id}`, opt);
  assert.equal(e.status, 200);
  await sql('DELETE FROM skladki WHERE id=$1', [skladka.id]);
  assert.equal((await api('POST', '/backup/skladka/restore', { ...opt, body: e.json })).status, 200);
  assert.equal((await sql('SELECT 1 FROM wplaty WHERE skladka_id=$1', [skladka.id])).length, 3);
});

test('odtwarzanie składki: typ załącznika wynika z bajtów pliku, a nie z backupu', async () => {
  const opt = { token: admin.token, stepUp: admin.id };
  const e = await api('GET', `/backup/skladka/${skladka.id}`, opt);
  const dane = JSON.parse(JSON.stringify(e.json));
  const [w] = dane.data.wyplaty;
  dane.data.wyplaty_zalaczniki = [{ id: '11111111-1111-4111-8111-111111111111', wyplata_id: w.id, nazwa: 'zly.html', typ: 'application/pdf', dane_b64: Buffer.from('<script>1</script>').toString('base64'), created_at: new Date().toISOString() }];
  const r = await api('POST', '/backup/skladka/restore', { ...opt, body: dane });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /niedozwolony typ/);
});

test('pełny backup powyżej 15 MB wraca kompletny; bez uprawnień nie jest parsowany', async () => {
  const opt = { token: admin.token, stepUp: admin.id };
  const [w] = await sql('SELECT id FROM wyplaty LIMIT 1');
  await sql(`INSERT INTO wyplaty_zalaczniki (wyplata_id, nazwa, typ, dane) VALUES ($1,'duzy.pdf','application/pdf',$2)`, [w.id, Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(13 * 1024 * 1024 - 8, 1)])]);
  await sql(`INSERT INTO blokady (typ, wartosc) VALUES ('ip','6.6.6.6')`);
  const b = await api('GET', '/backup', opt);
  assert.ok(JSON.stringify(b.json).length > 16 * 1024 * 1024);
  await sql('DELETE FROM blokady');
  const przed = await sql('SELECT login, email_hmac FROM uzytkownicy ORDER BY login');
  assert.equal((await api('POST', '/backup/restore', { token: ksiegowy.token, body: { version: 1 } })).status, 403);
  assert.equal((await api('POST', '/backup/restore', { ...opt, body: b.json })).status, 200);
  assert.deepEqual(await sql('SELECT login, email_hmac FROM uzytkownicy ORDER BY login'), przed);
  assert.equal((await sql(`SELECT 1 FROM blokady WHERE wartosc='6.6.6.6'`)).length, 1);
  assert.equal((await sql(`SELECT octet_length(dane) AS n FROM wyplaty_zalaczniki WHERE nazwa='duzy.pdf'`))[0].n, 13 * 1024 * 1024);
});

test('za duże zwykłe żądanie daje 413', async () => {
  const r = await api('POST', '/wplaty', { token: ksiegowy.token, body: { x: 'a'.repeat(16 * 1024 * 1024) } });
  assert.equal(r.status, 413);
});
