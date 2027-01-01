// Wspólne funkcje CSV (separator ';'): bezpieczny eksport i parser wiersza do importu.

// Pole CSV: neutralizuje wiodące znaki formuł Excela (=, +, -, @, tab, CR — także po spacjach)
// i zawsze cytuje, żeby separator ';' lub cudzysłów w danych nie tworzył nowych komórek.
export function csvField(val) {
  let s = String(val ?? '');
  if (/^[\s]*[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function csvRow(values) {
  return values.map(csvField).join(';');
}

// Parser jednego wiersza CSV z cytowaniem ("" = cudzysłów) i separatorem ';'.
export function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let wCudzyslowie = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (wCudzyslowie) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else wCudzyslowie = false;
      } else cur += c;
    } else if (c === '"') wCudzyslowie = true;
    else if (c === ';') { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}
