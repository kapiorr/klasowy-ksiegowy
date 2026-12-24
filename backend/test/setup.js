// Ładowane przez `node --import` przed testami: środowisko + podmiana bazy
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const klucz = 'ab'.repeat(32);
Object.assign(process.env, {
  NODE_ENV: 'test', PORT: '3999', DATABASE_URL: 'pglite', JWT_SECRET: 'test-jwt', PEPPER: 'test-pepper',
  MFA_ENCRYPTION_KEY: klucz, DATA_ENCRYPTION_KEY: klucz, APP_URL: 'http://localhost',
  ADMIN_LOGIN: 'admin', ADMIN_HASLO: 'Test-Haslo-123!',
  EMAIL_SERVER: '127.0.0.1', EMAIL_SERVER_PORT: '1', EMAIL_FROM: 'test@example.com', // celowo niedostępny
  BACKUP_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ksiegowy-test-')),
});
delete process.env.ADMIN_EMAIL;

registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    return r.url.endsWith('/src/db.js') ? { ...r, url: new URL('./db-pglite.js', import.meta.url).href } : r;
  },
});

// Bez wyjścia do internetu (HIBP) — aplikacja traktuje to jak niedostępne API
const prawdziwyFetch = globalThis.fetch;
globalThis.fetch = (url, opcje) => (String(url).startsWith('http://127.0.0.1')
  ? prawdziwyFetch(url, opcje) : Promise.reject(new Error('sieć wyłączona w testach')));
