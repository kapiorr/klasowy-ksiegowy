import express from 'express';

// Domyślny limit ciała JSON jest mały (ochrona przed zalewaniem pamięci przez niezalogowanych).
// Większe limity dostają tylko trasy, które ich potrzebują, a parser działa dopiero PO autoryzacji
// (wstawiany w routerze za requireKsiegowy/requireAdmin).
export const limitDomyslny = '100kb';
export const jsonDomyslny = express.json({ limit: limitDomyslny });
export const jsonZalaczniki = express.json({ limit: '15mb' }); // wypłaty: załączniki base64 (do 10 MB)
export const jsonImport = express.json({ limit: '1mb' });       // import CSV

// Ścieżki, dla których globalny (mały) parser ma się wyłączyć — parsują je własne parsery w routerach
const DUZE = [
  /^\/api\/wyplaty\/?$/,          // POST
  /^\/api\/wyplaty\/[^/]+\/?$/,   // PUT
  /^\/api\/ucznowie\/import-csv\/?$/,
  /^\/api\/uzytkownicy\/import-csv\/?$/,
];
export const maWlasnyParser = (req) =>
  ['POST', 'PUT'].includes(req.method) && DUZE.some(re => re.test(req.path));
