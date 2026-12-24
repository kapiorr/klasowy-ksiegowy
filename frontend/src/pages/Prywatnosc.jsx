import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';

// Informacja o przetwarzaniu danych osobowych (RODO art. 13/14).
// UWAGA: to szablon — administrator danych (np. rada rodziców / skarbnik klasy) powinien go
// sprawdzić i dostosować; nie jest to porada prawna. Dane administratora i kontakt
// ustawia się w .env (PRIVACY_CONTROLLER, PRIVACY_CONTACT).
export default function Prywatnosc() {
  const [info, setInfo] = useState({});
  useEffect(() => {
    fetch('/api/info').then(r => r.json()).then(setInfo).catch(() => {});
  }, []);
  const h2 = 'font-display text-lg font-700 text-ink dark:text-gray-100 mt-6 mb-2';
  const p = 'font-body text-sm text-ink/80 dark:text-gray-300 leading-relaxed';
  return (
    <div className="min-h-screen bg-sage-50 dark:bg-gray-900 py-10 px-4">
      <div className="max-w-2xl mx-auto bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-sage-100 dark:border-gray-700 p-6 sm:p-8">
        <Link to="/" className="font-body text-xs text-sage-600 hover:text-sage-700 underline">← Wróć</Link>
        <h1 className="font-display text-2xl font-800 text-ink dark:text-gray-100 mt-3">Informacja o przetwarzaniu danych osobowych</h1>

        <h2 className={h2}>1. Administrator danych</h2>
        <p className={p}>
          {info.privacy_controller || 'Skarbnik / rada rodziców klasy'}
          {info.class_name && <> — klasa {info.class_name}</>}
          {info.school_name && <>, {info.school_name}</>}.
          {info.privacy_contact
            ? <> Kontakt w sprawach danych osobowych: {info.privacy_contact}.</>
            : <> Kontakt: osoba prowadząca składki klasowe.</>}
        </p>

        <h2 className={h2}>2. Jakie dane i po co</h2>
        <p className={p}>
          Aplikacja służy do rozliczania dobrowolnych składek klasowych. Przetwarzamy: imię i nazwisko dziecka,
          informacje o wpłatach i wypłatach, a dla kont użytkowników — login, imię i nazwisko, adres e-mail i opcjonalnie numer
          telefonu oraz dane techniczne logowania (adres IP, dziennik zdarzeń) w celu bezpieczeństwa.
        </p>

        <h2 className={h2}>3. Podstawa prawna</h2>
        <p className={p}>
          Zgoda rodziców/opiekunów oraz prawnie uzasadniony interes administratora (przejrzyste rozliczanie
          wspólnych środków i bezpieczeństwo systemu) — art. 6 ust. 1 lit. a i f RODO.
        </p>

        <h2 className={h2}>4. Jak długo</h2>
        <p className={p}>
          Dane uczniów i wpłat — do końca rozliczenia składek w danym roku szkolnym, następnie ucznia można zanonimizować
          (dane osobowe są wtedy trwale usuwane, a kwoty zostają w księgowości bez możliwości powiązania z osobą).
          Dziennik zdarzeń (logi) przechowujemy {info.log_retention_days || 30} dni.
        </p>

        <h2 className={h2}>5. Komu udostępniamy</h2>
        <p className={p}>
          Dane widzą wyłącznie osoby upoważnione (skarbnik, administrator) oraz — w zakresie własnego dziecka — rodzice
          posiadający konto. Nie sprzedajemy danych ani nie przekazujemy ich poza Europejski Obszar Gospodarczy w celach
          marketingowych. Korzystamy z dostawców technicznych (hosting, poczta e-mail do wysyłki powiadomień).
        </p>

        <h2 className={h2}>6. Twoje prawa</h2>
        <p className={p}>
          Masz prawo dostępu do danych (można otrzymać ich kopię), sprostowania, usunięcia lub ograniczenia przetwarzania,
          sprzeciwu oraz wycofania zgody w dowolnym momencie. Masz też prawo wniesienia skargi do Prezesa Urzędu Ochrony
          Danych Osobowych (uodo.gov.pl). Aby skorzystać z praw, skontaktuj się z administratorem.
        </p>

        <h2 className={h2}>7. Bezpieczeństwo</h2>
        <p className={p}>
          Hasła są przechowywane w postaci haszy, wrażliwe pola (e-mail, telefon) szyfrowane, dostępne jest uwierzytelnianie
          dwuskładnikowe, a groźne operacje wymagają ponownego potwierdzenia tożsamości.
        </p>
      </div>
    </div>
  );
}
