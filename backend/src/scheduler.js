import fs from 'fs';
import path from 'path';
import db from './db.js';
import { encryptBackup } from './crypto.js';
import { sendDailyReport } from './dailyReport.js';
import { decryptField } from './fieldCrypto.js';
import { log } from './logger.js';

export const BACKUP_DIR = process.env.BACKUP_DIR || '/app/backups';

// Poziomy retencji:
// daily   — codzienne, trzymane 7 dni
// weekly  — tygodniowe (poniedziałek), trzymane 26 tygodni (6 mies.)
// monthly — miesięczne (1. dzień miesiąca), trzymane 12 miesięcy
// yearly  — roczne (1 stycznia), trzymane 8 lat

const RETENTION = {
  daily:   7,
  weekly:  26,
  monthly: 12,
  yearly:  8,
};

export async function generateBackup() {
  const [ucznowie, skladki, skladkaUcznowie, wplaty, wyplatyRaw, uzytkownicy, wyplatyZalaczniki, adminPowiadomienia, blokady] = await Promise.all([
    db.query('SELECT * FROM ucznowie ORDER BY created_at'),
    db.query('SELECT * FROM skladki ORDER BY created_at'),
    db.query('SELECT * FROM skladka_ucznowie'),
    db.query('SELECT * FROM wplaty ORDER BY created_at'),
    db.query('SELECT id, skladka_id, kwota, opis, data, created_at FROM wyplaty ORDER BY created_at'),
    db.query('SELECT id, login, haslo_hash, imie, nazwisko, rola, email_enc, email_hmac, telefon_enc, sms_powiadomienia, pomijaj_hibp, hibp_wycieklo, hibp_sprawdzono_at, hibp_dismissed_at, haslo_slabe, haslo_slabe_dismissed_at, uczen_id, mfa_secret, mfa_enabled, mfa_backup_codes, mfa_wymuszone, force_password_change, awaiting_password_reset, sessions_invalidated_at, created_at FROM uzytkownicy ORDER BY created_at'),
    db.query(`SELECT id, wyplata_id, nazwa, typ, encode(dane, 'base64') AS dane_b64, created_at FROM wyplaty_zalaczniki ORDER BY created_at`),
    db.query('SELECT uzytkownik_id, login_fail, login_blocked, mfa_fail, captcha_fail, reset_hasla, masowy_mailing, restore_backup, hibp_wyciekle, raport_dzienny, honeypot, podejrzane_zapytania, backup_nieautoryzowany, backup_blad FROM admin_powiadomienia'),
    db.query('SELECT typ, wartosc, powod, zablokowany_do FROM blokady'),
  ]);

  const wyplaty = wyplatyRaw.rows;

  return {
    version: 1,
    exported_at: new Date().toISOString(),
    data: {
      ucznowie: ucznowie.rows,
      skladki: skladki.rows,
      skladka_ucznowie: skladkaUcznowie.rows,
      wplaty: wplaty.rows,
      wyplaty,
      uzytkownicy: uzytkownicy.rows.map(u => ({
        ...u,
        email: decryptField(u.email_enc),
        telefon: decryptField(u.telefon_enc),
        email_enc: undefined, email_hmac: undefined, telefon_enc: undefined,
      })),
      wyplaty_zalaczniki: wyplatyZalaczniki.rows,
      admin_powiadomienia: adminPowiadomienia.rows,
        blokady: blokady.rows,
    },
  };
}

// Zwraca typ backupu dla danej daty
function backupType(now) {
  const d = now.getDate();
  const m = now.getMonth(); // 0=styczeń
  const dow = now.getDay(); // 0=niedziela, 1=poniedziałek

  if (d === 1 && m === 0) return 'yearly';   // 1 stycznia
  if (d === 1)            return 'monthly';  // 1. dzień miesiąca
  if (dow === 1)          return 'weekly';   // poniedziałek
  return 'daily';
}

function cleanOldBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return;
  const all = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.json'));

  for (const [type, keep] of Object.entries(RETENTION)) {
    const prefix = `backup-${type}-`;
    const files = all
      .filter(f => f.startsWith(prefix))
      .sort()
      .reverse(); // najnowsze pierwsze

    // Limit liczy dni, nie pliki — ręczne backupy z jednego dnia nie wypierają starszych
    const dzien = nazwa => nazwa.slice(prefix.length, prefix.length + 10);
    const zostaw = new Set([...new Set(files.map(dzien))].slice(0, keep));
    const toDelete = files.filter(f => !zostaw.has(dzien(f)));
    toDelete.forEach(f => {
      fs.unlinkSync(path.join(BACKUP_DIR, f));
      console.log(`Usunieto stary backup (${type}): ${f}`);
    });
  }

  // Usuń stare backupy bez prefiksu typu (format sprzed migracji)
  all
    .filter(f => f.startsWith('backup-') && !Object.keys(RETENTION).some(t => f.startsWith(`backup-${t}-`)))
    .forEach(f => {
      fs.unlinkSync(path.join(BACKUP_DIR, f));
      console.log(`Usunieto stary backup (legacy): ${f}`);
    });
}

let isRunning = false;

// Rzuca wyjątek przy niepowodzeniu — wywołujący decyduje, co z nim zrobić
export async function runBackup(now = new Date()) {
  if (isRunning) throw new Error('Backup już trwa');
  isRunning = true;
  try {
    if (!fs.existsSync(BACKUP_DIR)) {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }

    const type = backupType(now);
    const datestamp = now.toLocaleDateString('sv-SE'); // YYYY-MM-DD, czas lokalny jak w backupType
    const timestamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const filename = `backup-${type}-${datestamp}_${timestamp}.json`;
    const filepath = path.join(BACKUP_DIR, filename);

    console.log(`Generowanie backupu (${type}): ${filename}`);
    const backup = await generateBackup();
    const encrypted = encryptBackup(JSON.stringify(backup));
    const output = encrypted ?? backup;
    fs.writeFileSync(filepath, JSON.stringify(output), { mode: 0o600 });
    console.log(`Backup zapisany: ${filepath} (${(fs.statSync(filepath).size / 1024).toFixed(1)} KB)`);

    cleanOldBackups();
  } finally {
    isRunning = false;
  }
}

// Zaplanuj backup codziennie o BACKUP_HOUR
function scheduleDaily() {
  const hour = parseInt(process.env.BACKUP_HOUR ?? '5');
  const now = new Date();
  const next = new Date();
  next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);

  const delay = next - now;
  console.log(`Nastepny backup zaplanowany na: ${next.toLocaleString('pl-PL')} (za ${Math.round(delay / 60000)} min)`);

  const uruchom = () => runBackup().catch(async err => {
    console.error('Blad backupu:', err.message);
    // Nieudany backup nie może przejść bez echa — zapis w logu i mail do admina
    await log({ akcja: 'backup_nieudany', zasob: 'scheduler', sukces: false, szczegoly: `Automatyczny backup nie powiódł się: ${err.message}` }).catch(() => {});
    const { sendAdminAlert } = await import('./mailer.js');
    await sendAdminAlert(null, 'serwer', [{ typ: 'Backup', wartosc: `Automatyczny backup nie powiódł się: ${err.message}` }], 'backup_blad');
  });
  setTimeout(() => {
    uruchom();
    setInterval(uruchom, 24 * 60 * 60 * 1000);
  }, delay);
}

export function startScheduler() {
  scheduleDaily();
  scheduleDailyReport();
}

// Raport dzienny — o 7:00
function scheduleDailyReport() {
  const now = new Date();
  const next = new Date();
  next.setHours(7, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    sendDailyReport();
    setInterval(sendDailyReport, 24 * 60 * 60 * 1000);
  }, next - now);
  console.log(`Raport dzienny zaplanowany na: ${next.toLocaleString('pl-PL')} (za ${Math.round((next-now)/60000)} min)`);
}
