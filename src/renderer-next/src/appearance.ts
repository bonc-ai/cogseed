export const appearanceModes = ['light', 'dark', 'system'] as const;
type AppearanceMode = typeof appearanceModes[number];

const preferenceKey = 'cogseed.appearance';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

export function isAppearanceMode(value: unknown): value is AppearanceMode {
  return appearanceModes.some(mode => mode === value);
}

function readAppearance(): AppearanceMode {
  try {
    const stored = window.localStorage.getItem(preferenceKey);
    return isAppearanceMode(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

let appearance = readAppearance();

function applyAppearance() {
  document.documentElement.dataset.colorTheme = appearance === 'system'
    ? (systemDark.matches ? 'dark' : 'light')
    : appearance;
}

export function initializeAppearance() {
  applyAppearance();
  systemDark.addEventListener('change', applyAppearance);
}

export function getAppearance(): AppearanceMode {
  return appearance;
}

export function setAppearance(mode: AppearanceMode): boolean {
  appearance = mode;
  applyAppearance();
  try {
    window.localStorage.setItem(preferenceKey, mode);
    return true;
  } catch {
    return false;
  }
}
