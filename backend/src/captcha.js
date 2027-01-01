import crypto from 'crypto';
import sharp from 'sharp';

const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_PROB = 3;
const MAX_ZADAN = 10000;
// Odpowiedź zostaje na serwerze — klient dostaje tylko losowy identyfikator zadania
const zadania = new Map(); // token -> { answer, wygasa, proby }

setInterval(() => {
  const now = Date.now();
  for (const [t, z] of zadania) if (z.wygasa < now) zadania.delete(t);
}, 60 * 1000).unref();

function generateTask() {
  const ops = ['+', '-', '*'];
  const op = ops[Math.floor(Math.random() * ops.length)];
  let a, b, answer;
  if (op === '+') { a = Math.floor(Math.random() * 10) + 1; b = Math.floor(Math.random() * 10) + 1; answer = a + b; }
  else if (op === '-') { a = Math.floor(Math.random() * 10) + 5; b = Math.floor(Math.random() * 5) + 1; answer = a - b; }
  else { a = Math.floor(Math.random() * 5) + 2; b = Math.floor(Math.random() * 5) + 2; answer = a * b; }
  const opStr = op === '*' ? 'x' : op;
  return { question: `${a} ${opStr} ${b} = ?`, answer };
}

// GET /captcha/image — zwraca PNG + token w nagłówku
export async function captchaImage(req, res) {
  const { question, answer } = generateTask();
  const token = crypto.randomUUID();
  if (zadania.size >= MAX_ZADAN) zadania.delete(zadania.keys().next().value); // najstarsze
  zadania.set(token, { answer, wygasa: Date.now() + MAX_AGE_MS, proby: 0 });

  // Renderuj SVG → PNG przez sharp
  const w = 200, h = 64;
  const noise = Array.from({ length: 4 }, () =>
    `<line x1="${Math.random()*w}" y1="${Math.random()*h}" x2="${Math.random()*w}" y2="${Math.random()*h}" stroke="#cbd5e1" stroke-width="1"/>`
  ).join('');
  const dots = Array.from({ length: 12 }, () =>
    `<circle cx="${Math.random()*w}" cy="${Math.random()*h}" r="2" fill="#cbd5e1"/>`
  ).join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect width="${w}" height="${h}" fill="white" rx="8"/>
    ${noise}${dots}
    <text x="${w/2}" y="${h/2 + 10}" font-size="26" font-weight="bold"
      fill="#1e293b" text-anchor="middle" letter-spacing="4">${question}</text>
  </svg>`;

  const png = await sharp(Buffer.from(svg)).png().toBuffer();

  res.setHeader('Content-Type', 'image/png');
  res.setHeader('X-Captcha-Token', token);
  res.setHeader('Cache-Control', 'no-store');
  res.send(png);
}

// Weryfikacja: token z obrazka + odpowiedź użytkownika
// Tylko dla testów: odpowiedź do wygenerowanego zadania
export const odpowiedzDlaTestu = (token) => zadania.get(token)?.answer;

export function verifyCaptcha(token, input) {
  const z = zadania.get(token);
  if (!z || !input) return false;
  if (z.wygasa < Date.now()) { zadania.delete(token); return false; }
  const ok = Number(input) === z.answer;
  // Jednorazowe po sukcesie, z limitem błędnych prób
  if (ok || ++z.proby >= MAX_PROB) zadania.delete(token);
  return ok;
}
