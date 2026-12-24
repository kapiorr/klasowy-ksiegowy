import { useEffect, useRef, useState } from 'react';
import { registerStepUpHandler } from '../stepUp.js';

// Modal ponownego potwierdzenia tożsamości (hasło + kod MFA, jeśli konto ma MFA)
export default function StepUpModal() {
  const [open, setOpen] = useState(false);
  const [haslo, setHaslo] = useState('');
  const [kod, setKod] = useState('');
  const [mfa, setMfa] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const done = useRef(null);

  useEffect(() => registerStepUpHandler(resolve => {
    done.current = resolve;
    setHaslo(''); setKod(''); setMfa(false); setErr(''); setBusy(false);
    setOpen(true);
  }), []);

  const finish = (ok) => {
    setOpen(false); setHaslo(''); setKod('');
    const r = done.current; done.current = null;
    if (r) r(ok);
  };

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      const token = localStorage.getItem('token');
      const res = await fetch('/api/auth/potwierdz', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ haslo, ...(mfa ? { mfa_kod: kod } : {}) }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 200 && body.mfa_required) { setMfa(true); return; }
      if (res.ok && body.ok) { finish(true); return; }
      if (body.blocked) { window.location.href = '/zablokowany'; return; }
      if (res.status === 401) { localStorage.removeItem('token'); localStorage.removeItem('user'); window.location.href = '/login'; return; }
      setErr(body.error || 'Nie udało się potwierdzić');
      if (body.mfa_required) setMfa(true);
    } catch {
      setErr('Błąd połączenia');
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;
  const input = 'w-full border border-sage-200 dark:border-gray-600 rounded-xl px-4 py-2.5 font-body text-ink dark:text-gray-100 bg-white dark:bg-gray-700 focus:outline-none focus:border-sage-600';
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[110] p-4">
      <form onSubmit={submit} className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl w-full max-w-sm p-6">
        <div className="w-10 h-10 rounded-full flex items-center justify-center text-xl mb-3 mx-auto bg-sage-100 text-sage-600">🔒</div>
        <h2 className="font-display font-700 text-ink dark:text-gray-100 text-center mb-1">Potwierdź tożsamość</h2>
        <p className="font-body text-sm text-sage-600 dark:text-sage-400 text-center mb-4">
          Ta akcja jest wrażliwa. Podaj hasło{mfa ? ' i kod z aplikacji MFA' : ''}, aby kontynuować.
        </p>
        {err && <div className="font-body text-sm px-3 py-2 rounded-xl mb-3 bg-rose-50 text-rose-600 dark:bg-gray-700 dark:text-rose-300">{err}</div>}
        <input type="password" autoFocus autoComplete="current-password" placeholder="Hasło"
          value={haslo} onChange={e => setHaslo(e.target.value)} disabled={mfa && busy} className={`${input} mb-3`} required />
        {mfa && (
          <input type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="Kod MFA lub kod zapasowy"
            value={kod} onChange={e => setKod(e.target.value)} className={`${input} mb-3 text-center tracking-widest`} required />
        )}
        <div className="flex gap-3 mt-2">
          <button type="button" onClick={() => finish(false)}
            className="flex-1 border border-sage-200 dark:border-gray-600 rounded-xl py-2.5 font-body text-ink dark:text-gray-100 hover:bg-sage-50 dark:hover:bg-gray-700">
            Anuluj
          </button>
          <button type="submit" disabled={busy || !haslo || (mfa && !kod)}
            className="flex-1 bg-ink dark:bg-gray-900 text-white rounded-xl py-2.5 font-display font-600 hover:bg-sage-700 disabled:opacity-50">
            {busy ? '⏳' : 'Potwierdź'}
          </button>
        </div>
      </form>
    </div>
  );
}
