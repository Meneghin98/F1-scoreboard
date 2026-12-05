// Temi dell'app: i colori delle scuderie 2026 (definiti in index.css). La scelta
// vale solo per questo browser: ogni dispositivo, TV compresa, ha la sua.

export interface Theme {
  id: string; // valore di data-theme su <html>; "default" non lo imposta
  label: string;
  colors: [string, string]; // anteprima: header e striscia, come in index.css
}

export const DEFAULT_THEME = 'default';

export const THEMES: Theme[] = [
  { id: DEFAULT_THEME, label: 'Predefinito', colors: ['#1f1f2b', '#dc2626'] },
  { id: 'alpine', label: 'Alpine', colors: ['#0078c1', '#ff87bc'] },
  { id: 'aston-martin', label: 'Aston Martin', colors: ['#00594f', '#cedc00'] },
  { id: 'audi', label: 'Audi', colors: ['#d6dade', '#e4002b'] },
  { id: 'cadillac', label: 'Cadillac', colors: ['#f2f2f2', '#000000'] },
  { id: 'ferrari', label: 'Ferrari', colors: ['#9e0018', '#ffeb00'] },
  { id: 'haas', label: 'Haas', colors: ['#f0f0f0', '#e6002b'] },
  { id: 'mclaren', label: 'McLaren', colors: ['#ff8000', '#111111'] },
  { id: 'mercedes', label: 'Mercedes', colors: ['#000000', '#00d7b6'] },
  { id: 'racing-bulls', label: 'Racing Bulls', colors: ['#2b4bff', '#ffcc00'] },
  { id: 'red-bull', label: 'Red Bull Racing', colors: ['#040a22', '#e21b4d'] },
  { id: 'williams', label: 'Williams', colors: ['#005aff', '#64c4ff'] },
];

const STORAGE_KEY = 'theme';

export function savedTheme(): string {
  const id = localStorage.getItem(STORAGE_KEY);
  return THEMES.some((t) => t.id === id) ? (id as string) : DEFAULT_THEME;
}

// Applica il tema alla pagina; con save lo ricorda anche per le prossime visite.
export function applyTheme(id: string, save = false) {
  const root = document.documentElement;
  if (id === DEFAULT_THEME) delete root.dataset.theme;
  else root.dataset.theme = id;
  if (save) localStorage.setItem(STORAGE_KEY, id);
}

// All'avvio: il tema salvato, e quello scelto in un'altra scheda dello stesso browser.
export function initTheme() {
  applyTheme(savedTheme());
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) applyTheme(savedTheme());
  });
}
