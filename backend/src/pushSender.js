import * as webpush from 'web-push';
import db from './db.js';

// Endpoint podaje klient, a żądanie wysyła serwer — bez listy dozwolonych hostów
// byłby to SSRF. Serwery push: Chrome/Edge/Samsung, Firefox, Windows, Safari.
const HOSTY_PUSH = [
  'fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com',
  'notify.windows.com', 'push.apple.com',
];

export function dozwolonyEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username
      && HOSTY_PUSH.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch {
    return false;
  }
}

function initWebPush() {
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subj = process.env.VAPID_SUBJECT;
  if (pub && priv && subj) {
    webpush.setVapidDetails(subj, pub, priv);
    return true;
  }
  return false;
}

export async function sendPushToUsers(uzytkownikIds, title, body, url = '/') {
  if (!initWebPush() || !uzytkownikIds?.length) return { wyslano: 0, bledy: [] };

  const result = await db.query(
    `SELECT id, uzytkownik_id, subscription FROM push_subscriptions
     WHERE uzytkownik_id = ANY($1::uuid[])`,
    [uzytkownikIds]
  );

  let wyslano = 0;
  const bledy = [];

  for (const row of result.rows) {
    if (!dozwolonyEndpoint(row.subscription?.endpoint)) continue;
    try {
      await webpush.sendNotification(row.subscription, JSON.stringify({ title, body, url }));
      wyslano++;
    } catch (err) {
      if (err.statusCode === 410 || err.statusCode === 404) {
        await db.query('DELETE FROM push_subscriptions WHERE id=$1', [row.id]);
      } else {
        bledy.push(`${row.uzytkownik_id}: ${err.message}`);
      }
    }
  }

  return { wyslano, bledy };
}
