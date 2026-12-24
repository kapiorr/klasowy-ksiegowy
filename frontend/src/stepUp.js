// Ponowne potwierdzenie tożsamości (step-up) — wspólny mechanizm dla całej aplikacji.
// Gdy backend zwróci 403 { step_up_required: true }, pokazujemy modal (StepUpModal),
// a po udanym potwierdzeniu powtarzamy oryginalne żądanie.

let handler = null;
let current = null;

export function registerStepUpHandler(fn) {
  handler = fn;
  return () => { if (handler === fn) handler = null; };
}

// Zwraca Promise<boolean> — true, gdy użytkownik się potwierdził
export function requestStepUp() {
  if (current) return current; // jeden modal naraz, równoległe żądania czekają na ten sam wynik
  if (!handler) return Promise.resolve(false);
  current = new Promise(resolve => handler(ok => { current = null; resolve(ok); }));
  return current;
}

// fetch z automatycznym potwierdzeniem i jednym ponowieniem
export async function fetchWithStepUp(url, init = {}) {
  const opts = { credentials: 'include', ...init };
  let res = await fetch(url, opts);
  if (res.status === 403) {
    const body = await res.clone().json().catch(() => ({}));
    if (body.step_up_required) {
      if (!(await requestStepUp())) throw new Error('Anulowano potwierdzenie tożsamości');
      res = await fetch(url, opts);
    }
  }
  return res;
}
