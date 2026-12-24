import jwt from 'jsonwebtoken';
import db from '../db.js';

// Ścieżki dostępne, gdy konto ma wymuszone MFA, ale jeszcze go nie skonfigurowało
const DOZWOLONE_BEZ_MFA = ['/api/auth/mfa/', '/api/auth/logout', '/api/uzytkownicy/me', '/api/config'];

export async function requireAuth(req, res, next) {
  // Token z httpOnly cookie (preferowany) lub nagłówka Authorization (fallback)
  const header = req.headers.authorization;
  const token = req.cookies?.token || (header?.startsWith('Bearer ') ? header.slice(7) : null);
  if (!token) return res.status(401).json({ error: 'Brak tokenu' });

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Nieprawidłowy token' });
  }
  // Tokeny pomocnicze (step-up, zmiana hasła) nie są tokenami sesji
  if (decoded.purpose) return res.status(401).json({ error: 'Nieprawidłowy token' });

  let konto;
  try {
    const result = await db.query(
      `SELECT login, rola, uczen_id, mfa_enabled, mfa_wymuszone, sessions_invalidated_at,
              EXISTS (SELECT 1 FROM uniewaznione_tokeny WHERE jti = $2::uuid) AS wylogowany
       FROM uzytkownicy WHERE id=$1`,
      [decoded.id, decoded.jti || null]
    );
    konto = result.rows[0];
  } catch {
    return res.status(503).json({ error: 'Błąd serwera — spróbuj ponownie' });
  }

  // Brak wiersza = konto usunięte = 401
  if (!konto) return res.status(401).json({ error: 'Konto nie istnieje — zaloguj się ponownie' });
  const uniewazniono = konto.sessions_invalidated_at && new Date(konto.sessions_invalidated_at).getTime();
  if (konto.wylogowany || (uniewazniono && uniewazniono > decoded.iat * 1000)) {
    return res.status(401).json({ error: 'Sesja wygasła — zaloguj się ponownie' });
  }

  const sciezka = req.originalUrl.split('?')[0];
  if (konto.mfa_wymuszone && !konto.mfa_enabled && !DOZWOLONE_BEZ_MFA.some(p => sciezka.startsWith(p))) {
    res.locals.oczekiwanaOdmowa = true;
    return res.status(403).json({ error: 'Najpierw włącz MFA w Ustawieniach', mfa_setup_required: true });
  }

  // Rola i przypisany uczeń zawsze z bazy — token może mieć nieaktualne
  req.user = { ...decoded, login: konto.login, rola: konto.rola, uczen_id: konto.uczen_id };
  next();
}

export function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.rola !== 'admin') {
      return res.status(403).json({ error: 'Brak uprawnień — wymagana rola admin' });
    }
    next();
  });
}

export function requireKsiegowy(req, res, next) {
  requireAuth(req, res, () => {
    if (!['admin', 'ksiegowy'].includes(req.user.rola)) {
      return res.status(403).json({ error: 'Brak uprawnień' });
    }
    next();
  });
}

export function requireKsiegowyOrPelny(req, res, next) {
  requireAuth(req, res, () => {
    if (!['admin', 'ksiegowy', 'podglad_pelny'].includes(req.user.rola)) {
      return res.status(403).json({ error: 'Brak uprawnień' });
    }
    next();
  });
}

// ── Ponowne potwierdzenie tożsamości (step-up) ────────────────────────────────
// Groźne akcje (restore/pobranie backupu, usuwanie, zmiana ról) wymagają świeżego
// potwierdzenia hasłem (+ MFA, jeśli włączone). Potwierdzenie to krótkotrwałe ciasteczko
// httpOnly wystawiane przez POST /api/auth/potwierdz, ważne STEP_UP_MINUTES minut.
export const STEP_UP_MINUTES = parseInt(process.env.STEP_UP_MINUTES, 10) || 5;

export function hasStepUp(req) {
  try {
    const t = req.cookies?.step_up;
    if (!t || !req.user) return false;
    const d = jwt.verify(t, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    return d.purpose === 'step-up' && d.id === req.user.id;
  } catch {
    return false;
  }
}

// Używać PO requireAuth/requireAdmin/requireKsiegowy (potrzebuje req.user)
export function requireStepUp(req, res, next) {
  if (hasStepUp(req)) return next();
  res.locals.oczekiwanaOdmowa = true;
  return res.status(403).json({
    error: 'Ta akcja wymaga ponownego potwierdzenia tożsamości',
    step_up_required: true,
  });
}
