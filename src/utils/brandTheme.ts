export type BrandSurfaceMode = 'classic' | 'tinted' | 'vibrant';

export interface BrandThemePreset {
  id: string;
  name: string;
  description: string;
  primaryColour: string;
  secondaryColour: string;
  recommendedMode: BrandSurfaceMode;
}

export const BRAND_THEME_PRESETS: BrandThemePreset[] = [
  {
    id: 'estudy-classic',
    name: 'eStudy Classic',
    description: 'Deep marine navy with vibrant emerald accents',
    primaryColour: '#052B66',
    secondaryColour: '#45CC42',
    recommendedMode: 'vibrant',
  },
  {
    id: 'master-v9-gold',
    name: 'Master v9.0 Executive',
    description: 'Academic navy paired with warm executive gold',
    primaryColour: '#1B365D',
    secondaryColour: '#B68D2C',
    recommendedMode: 'tinted',
  },
  {
    id: 'ocean-teal',
    name: 'Ocean Slate & Teal',
    description: 'Midnight slate anchored by crisp studio teal',
    primaryColour: '#0F172A',
    secondaryColour: '#0D9488',
    recommendedMode: 'vibrant',
  },
  {
    id: 'indigo-coral',
    name: 'Royal Indigo & Coral',
    description: 'Rich indigo balanced with energetic coral orange',
    primaryColour: '#1E1B4B',
    secondaryColour: '#F97316',
    recommendedMode: 'vibrant',
  },
  {
    id: 'forest-amber',
    name: 'Botanical Forest & Amber',
    description: 'Deep pine green paired with sunlit gold amber',
    primaryColour: '#14532D',
    secondaryColour: '#EAB308',
    recommendedMode: 'tinted',
  },
  {
    id: 'burgundy-sky',
    name: 'Burgundy & Cerulean',
    description: 'Executive wine burgundy with bright sky blue',
    primaryColour: '#4C0519',
    secondaryColour: '#0284C7',
    recommendedMode: 'vibrant',
  },
];

export function normalizeHex(hex: string | undefined | null, fallback = '#052B66'): string {
  if (!hex || typeof hex !== 'string') return fallback;
  const trimmed = hex.trim();
  if (/^#[0-9A-Fa-f]{6}$/.test(trimmed)) return trimmed.toUpperCase();
  const short = trimmed.match(/^#([0-9A-Fa-f])([0-9A-Fa-f])([0-9A-Fa-f])$/);
  if (short) {
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase();
  }
  return fallback;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = normalizeHex(hex).slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map(v => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

/**
 * Blend two hex colours: weightA = 1 returns hexA, weightA = 0 returns hexB.
 */
export function mixHex(hexA: string, hexB: string, weightA: number): string {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const w = Math.max(0, Math.min(1, weightA));
  return rgbToHex(
    a.r * w + b.r * (1 - w),
    a.g * w + b.g * (1 - w),
    a.b * w + b.b * (1 - w)
  );
}

export function darkenHex(hex: string, amount = 0.16): string {
  return mixHex('#090D16', hex, amount);
}

export function hexToRgba(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function getRelativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  const linearize = (channel: number) => {
    const sRGB = channel / 255;
    return sRGB <= 0.03928 ? sRGB / 12.92 : Math.pow((sRGB + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

export function getContrastRatio(hexA: string, hexB: string): number {
  const lumA = getRelativeLuminance(hexA);
  const lumB = getRelativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Pick high-contrast foreground text (#FFFFFF or dark ink) that achieves >= 4.5:1 AA contrast when possible.
 */
export function getContrastText(bgHex: string, preferredDark = '#0F172A'): string {
  const lightRatio = getContrastRatio(bgHex, '#FFFFFF');
  const darkRatio = getContrastRatio(bgHex, preferredDark);
  if (lightRatio >= 4.5 && lightRatio >= darkRatio) return '#FFFFFF';
  if (darkRatio >= 4.5 && darkRatio >= lightRatio) return preferredDark;
  if (lightRatio > darkRatio) return '#FFFFFF';
  const deeper = '#020617';
  if (getContrastRatio(bgHex, deeper) >= 4.5) return deeper;
  return getContrastRatio(bgHex, '#000000') > lightRatio ? '#000000' : '#FFFFFF';
}

/**
 * Ensure secondary accent text rendered on crisp white (#FFFFFF) meets >= 4.5:1 WCAG AA contrast.
 */
export function getReadableAccentInk(secondaryHex: string): string {
  const norm = normalizeHex(secondaryHex, '#45CC42');
  if (getContrastRatio(norm, '#FFFFFF') >= 4.5) return norm;
  for (let step = 0.1; step <= 0.85; step += 0.05) {
    const candidate = mixHex('#0F172A', norm, step);
    if (getContrastRatio(candidate, '#FFFFFF') >= 4.7) {
      return candidate;
    }
  }
  return '#0F172A';
}

export interface ComputedBrandTokens {
  primary: string;
  primaryDark: string;
  primaryContrast: string;
  primarySoft: string;
  primaryTint: string;
  primaryBorder: string;
  secondary: string;
  secondaryDark: string;
  secondaryContrast: string;
  secondaryInk: string;
  secondarySoft: string;
  secondaryTint: string;
  secondaryBorder: string;
  gradient: string;
  surface: string;
  surfaceMode: BrandSurfaceMode;
}

export function computeBrandThemeTokens(
  rawPrimary?: string | null,
  rawSecondary?: string | null,
  surfaceMode: BrandSurfaceMode = 'vibrant'
): ComputedBrandTokens {
  const primary = normalizeHex(rawPrimary, '#052B66');
  const secondary = normalizeHex(rawSecondary, '#45CC42');

  const primaryDark = darkenHex(primary, 0.22);
  const primaryContrast = getContrastText(primary);
  const primarySoft = hexToRgba(primary, 0.09);
  const primaryTint = mixHex(primary, '#FFFFFF', 0.08);
  const primaryBorder = hexToRgba(primary, 0.26);

  const secondaryDark = darkenHex(secondary, 0.16);
  const secondaryContrast = getContrastText(secondary);
  const secondaryInk = getReadableAccentInk(secondary);

  const softAlpha =
    surfaceMode === 'vibrant' ? 0.18 : surfaceMode === 'tinted' ? 0.14 : 0.1;
  const tintWeight =
    surfaceMode === 'vibrant' ? 0.14 : surfaceMode === 'tinted' ? 0.11 : 0.07;

  const secondarySoft = hexToRgba(secondary, softAlpha);
  const secondaryTint = mixHex(secondary, '#FFFFFF', tintWeight);
  const secondaryBorder = hexToRgba(secondary, surfaceMode === 'vibrant' ? 0.55 : 0.38);

  // Subtle multi-stop brand gradient weaving primary -> primary/secondary blend so secondary enriches dark headers
  const gradientEnd =
    surfaceMode === 'classic'
      ? darkenHex(primary, 0.14)
      : mixHex(primary, secondary, surfaceMode === 'vibrant' ? 0.78 : 0.85);
  const gradient = `linear-gradient(135deg, ${primary} 0%, ${mixHex(primary, gradientEnd, 0.45)} 58%, ${gradientEnd} 100%)`;

  const surface =
    surfaceMode === 'tinted'
      ? mixHex(secondary, mixHex(primary, '#F8FAFC', 0.04), 0.045)
      : surfaceMode === 'vibrant'
      ? mixHex(secondary, '#F4F7FB', 0.03)
      : '#F5F7FA';

  return {
    primary,
    primaryDark,
    primaryContrast,
    primarySoft,
    primaryTint,
    primaryBorder,
    secondary,
    secondaryDark,
    secondaryContrast,
    secondaryInk,
    secondarySoft,
    secondaryTint,
    secondaryBorder,
    gradient,
    surface,
    surfaceMode,
  };
}

const THEME_MODE_STORAGE_PREFIX = 'estudy_theme_mode_';

export function getStoredSurfaceMode(companyId?: string | null): BrandSurfaceMode {
  try {
    const key = `${THEME_MODE_STORAGE_PREFIX}${companyId || 'default'}`;
    const raw = localStorage.getItem(key);
    if (raw === 'classic' || raw === 'tinted' || raw === 'vibrant') {
      return raw;
    }
  } catch {
    // ignore storage failures
  }
  return 'vibrant';
}

export function saveStoredSurfaceMode(
  companyId: string | undefined | null,
  mode: BrandSurfaceMode
): void {
  try {
    const key = `${THEME_MODE_STORAGE_PREFIX}${companyId || 'default'}`;
    localStorage.setItem(key, mode);
  } catch {
    // ignore storage failures
  }
}

export function applyBrandThemeToDocument(
  rawPrimary?: string | null,
  rawSecondary?: string | null,
  surfaceMode: BrandSurfaceMode = 'vibrant'
): ComputedBrandTokens {
  const tokens = computeBrandThemeTokens(rawPrimary, rawSecondary, surfaceMode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement.style;
    root.setProperty('--brand-primary', tokens.primary);
    root.setProperty('--brand-primary-dark', tokens.primaryDark);
    root.setProperty('--brand-primary-contrast', tokens.primaryContrast);
    root.setProperty('--brand-primary-soft', tokens.primarySoft);
    root.setProperty('--brand-primary-tint', tokens.primaryTint);
    root.setProperty('--brand-primary-border', tokens.primaryBorder);
    root.setProperty('--brand-secondary', tokens.secondary);
    root.setProperty('--brand-secondary-dark', tokens.secondaryDark);
    root.setProperty('--brand-secondary-contrast', tokens.secondaryContrast);
    root.setProperty('--brand-secondary-ink', tokens.secondaryInk);
    root.setProperty('--brand-secondary-soft', tokens.secondarySoft);
    root.setProperty('--brand-secondary-tint', tokens.secondaryTint);
    root.setProperty('--brand-secondary-border', tokens.secondaryBorder);
    root.setProperty('--brand-gradient', tokens.gradient);
    root.setProperty('--brand-surface', tokens.surface);
  }
  return tokens;
}

export type BackgroundAssetId =
  | 'none'
  | 'bg1'
  | 'bg2'
  | 'bg3'
  | 'bg4'
  | 'bg5'
  | 'bg6'
  | 'bg7'
  | 'bg8'
  | 'bg9'
  | 'bg10'
  | 'bg11'
  | 'bg12'
  | 'bg13'
  | 'bg14'
  | 'bg15';

export interface BackgroundAssetOption {
  id: Exclude<BackgroundAssetId, 'none'>;
  label: string;
  src: string;
}

export interface WorkspaceBackgroundSettings {
  imageId: BackgroundAssetId;
  opacity: number; // percentage 0..40
  autoRotate?: boolean;
}

export const WORKSPACE_BACKGROUND_ASSETS: BackgroundAssetOption[] = [
  { id: 'bg1', label: 'Partnership Skyline', src: '/src/assets/bg1.jpg' },
  { id: 'bg2', label: 'Digital & Analog Desk', src: '/src/assets/bg2.jpg' },
  { id: 'bg3', label: 'Knowledge Stream', src: '/src/assets/bg3.jpg' },
  { id: 'bg4', label: 'Manuscript & Code', src: '/src/assets/bg4.jpg' },
  { id: 'bg5', label: 'Learning Portal', src: '/src/assets/bg5.jpg' },
  { id: 'bg6', label: 'Mind & Open Book', src: '/src/assets/bg6.jpg' },
  { id: 'bg7', label: 'Illuminated Library', src: '/src/assets/bg7.jpg' },
  { id: 'bg8', label: 'Strategy Boardroom', src: '/src/assets/bg8.jpg' },
  { id: 'bg9', label: 'Sprint Workshop', src: '/src/assets/bg9.jpg' },
  { id: 'bg10', label: 'Design Collaboration', src: '/src/assets/bg10.jpg' },
  { id: 'bg11', label: 'Book Stack & Lamp', src: '/src/assets/bg11.jpg' },
  { id: 'bg12', label: 'Pages of Knowledge', src: '/src/assets/bg12.jpg' },
  { id: 'bg13', label: 'Code & Data Vortex', src: '/src/assets/bg13.jpg' },
  { id: 'bg14', label: 'Enter Key Studio', src: '/src/assets/bg14.jpg' },
  { id: 'bg15', label: 'Tree of Learning', src: '/src/assets/bg15.jpg' },
];

export const DEFAULT_BACKGROUND_OPACITY = 20;
export const BACKGROUND_ROTATION_INTERVAL_MS = 5 * 60 * 1000;

export const DEFAULT_WORKSPACE_BACKGROUND: WorkspaceBackgroundSettings = {
  imageId: 'bg8',
  opacity: DEFAULT_BACKGROUND_OPACITY,
  autoRotate: true,
};

export function clampBackgroundOpacity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BACKGROUND_OPACITY;
  return Math.max(0, Math.min(40, Math.round(value)));
}

export function isValidBackgroundAssetId(value: unknown): value is BackgroundAssetId {
  return (
    value === 'none' ||
    WORKSPACE_BACKGROUND_ASSETS.some(asset => asset.id === value)
  );
}

export function getBackgroundAssetSrc(imageId: BackgroundAssetId): string | null {
  if (imageId === 'none') return null;
  const found = WORKSPACE_BACKGROUND_ASSETS.find(asset => asset.id === imageId);
  return found ? found.src : null;
}

export function getNextBackgroundAssetId(
  currentId: BackgroundAssetId
): Exclude<BackgroundAssetId, 'none'> {
  const assets = WORKSPACE_BACKGROUND_ASSETS;
  if (assets.length === 0) return 'bg8';
  const currentIdx = assets.findIndex(asset => asset.id === currentId);
  if (currentIdx === -1) return assets[0].id;
  return assets[(currentIdx + 1) % assets.length].id;
}

const BACKGROUND_STORAGE_PREFIX = 'estudy_workspace_bg_';

export function getStoredBackgroundSettings(
  companyId?: string | null
): WorkspaceBackgroundSettings {
  try {
    const key = `${BACKGROUND_STORAGE_PREFIX}${companyId || 'default'}`;
    const raw = localStorage.getItem(key);
    if (!raw) return DEFAULT_WORKSPACE_BACKGROUND;
    const parsed = JSON.parse(raw);
    const imageId = isValidBackgroundAssetId(parsed?.imageId)
      ? parsed.imageId
      : DEFAULT_WORKSPACE_BACKGROUND.imageId;
    const isLegacyDefaultEntry =
      typeof parsed?.autoRotate !== 'boolean' &&
      imageId === DEFAULT_WORKSPACE_BACKGROUND.imageId &&
      parsed?.opacity === 10;
    const opacity = isLegacyDefaultEntry
      ? DEFAULT_BACKGROUND_OPACITY
      : typeof parsed?.opacity === 'number'
      ? clampBackgroundOpacity(parsed.opacity)
      : DEFAULT_BACKGROUND_OPACITY;
    const autoRotate =
      typeof parsed?.autoRotate === 'boolean' ? parsed.autoRotate : imageId !== 'none';
    return { imageId, opacity, autoRotate };
  } catch {
    return DEFAULT_WORKSPACE_BACKGROUND;
  }
}

export function saveStoredBackgroundSettings(
  companyId: string | undefined | null,
  settings: WorkspaceBackgroundSettings
): void {
  try {
    const key = `${BACKGROUND_STORAGE_PREFIX}${companyId || 'default'}`;
    const imageId = isValidBackgroundAssetId(settings.imageId)
      ? settings.imageId
      : DEFAULT_WORKSPACE_BACKGROUND.imageId;
    const normalized: WorkspaceBackgroundSettings = {
      imageId,
      opacity: clampBackgroundOpacity(settings.opacity),
      autoRotate: settings.autoRotate !== false,
    };
    localStorage.setItem(key, JSON.stringify(normalized));
  } catch {
    // ignore storage failures
  }
}
