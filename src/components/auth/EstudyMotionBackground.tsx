import React, { useEffect, useRef, useState } from 'react';
import { Minus, Plus, SlidersHorizontal, Sun, X } from 'lucide-react';

export const MCB_BACKDROP_SRC = '/src/assets/MCB.jpg';
export const AUTH_MOTION_INTENSITY_KEY = 'estudy_auth_mcb_motion_v2';
export const DEFAULT_MOTION_INTENSITY = 75;
export const MIN_MOTION_INTENSITY = 15;
export const MAX_MOTION_INTENSITY = 100;
export const MOTION_INTENSITY_STEP = 5;

export const AUTH_BRIGHTNESS_KEY = 'estudy_auth_mcb_brightness_v1';
export const DEFAULT_BRIGHTNESS = 75;
export const MIN_BRIGHTNESS = 30;
export const MAX_BRIGHTNESS = 100;
export const BRIGHTNESS_STEP = 5;

// Exact MCB.jpg native resolution (2752 x 1536) and fingertip contact anchor
const MCB_WIDTH = 2752;
const MCB_HEIGHT = 1536;
const CONTACT_X_RATIO = 0.506;
const CONTACT_Y_RATIO = 0.52;

export function clampMotionIntensity(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MOTION_INTENSITY;
  const clamped = Math.max(MIN_MOTION_INTENSITY, Math.min(MAX_MOTION_INTENSITY, num));
  return Math.round(clamped / MOTION_INTENSITY_STEP) * MOTION_INTENSITY_STEP;
}

export function readStoredMotionIntensity(): number {
  try {
    const raw = localStorage.getItem(AUTH_MOTION_INTENSITY_KEY);
    if (raw !== null) {
      return clampMotionIntensity(raw);
    }
  } catch {
    // ignore storage restrictions
  }
  return DEFAULT_MOTION_INTENSITY;
}

export function saveStoredMotionIntensity(intensity: number): void {
  try {
    localStorage.setItem(AUTH_MOTION_INTENSITY_KEY, String(clampMotionIntensity(intensity)));
  } catch {
    // ignore storage restrictions
  }
}

export function clampBrightness(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_BRIGHTNESS;
  const clamped = Math.max(MIN_BRIGHTNESS, Math.min(MAX_BRIGHTNESS, num));
  return Math.round(clamped / BRIGHTNESS_STEP) * BRIGHTNESS_STEP;
}

export function readStoredBrightness(): number {
  try {
    const raw = localStorage.getItem(AUTH_BRIGHTNESS_KEY);
    if (raw !== null) {
      return clampBrightness(raw);
    }
  } catch {
    // ignore storage restrictions
  }
  return DEFAULT_BRIGHTNESS;
}

export function saveStoredBrightness(brightness: number): void {
  try {
    localStorage.setItem(AUTH_BRIGHTNESS_KEY, String(clampBrightness(brightness)));
  } catch {
    // ignore storage restrictions
  }
}

type EducationalIconKind = 'paper' | 'cap' | 'uibox' | 'book';

interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  hue: 'cyan' | 'ice' | 'blue';
  curve: number;
}

interface EmittedIcon {
  kind: EducationalIconKind;
  startX: number;
  startY: number;
  driftX: number;
  driftY: number;
  arcOffset: number;
  life: number;
  maxLife: number;
  baseSize: number;
  tilt: number;
  tiltSpeed: number;
  accent: 'cyan' | 'green';
}

interface AtmosphereToken {
  text: string;
  x: number;
  y: number;
  vy: number;
  vx: number;
  phase: number;
  size: number;
  alpha: number;
}

interface EmberParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  phase: number;
  alpha: number;
}

interface EstudyMotionBackgroundProps {
  intensity: number;
  onChangeIntensity: (next: number) => void;
  align?: 'right' | 'center';
  scrimMode?: 'minimal' | 'balanced';
  children: React.ReactNode;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawEducationalIcon(
  ctx: CanvasRenderingContext2D,
  icon: EmittedIcon,
  x: number,
  y: number,
  scale: number,
  alpha: number
) {
  const s = icon.baseSize * scale;
  const strokeMain =
    icon.accent === 'green'
      ? `rgba(110, 231, 183, ${alpha})`
      : `rgba(125, 211, 252, ${alpha})`;
  const fillGlow =
    icon.accent === 'green'
      ? `rgba(16, 185, 129, ${alpha * 0.18})`
      : `rgba(14, 165, 233, ${alpha * 0.2})`;

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(icon.tilt);
  ctx.lineWidth = Math.max(1.1, s * 0.065);
  ctx.strokeStyle = strokeMain;
  ctx.fillStyle = fillGlow;
  ctx.shadowColor =
    icon.accent === 'green'
      ? `rgba(69, 204, 66, ${alpha * 0.7})`
      : `rgba(56, 189, 248, ${alpha * 0.85})`;
  ctx.shadowBlur = 14;

  if (icon.kind === 'paper') {
    const w = s * 0.78;
    const h = s * 1.0;
    const fold = s * 0.22;
    ctx.beginPath();
    ctx.moveTo(-w / 2, -h / 2);
    ctx.lineTo(w / 2 - fold, -h / 2);
    ctx.lineTo(w / 2, -h / 2 + fold);
    ctx.lineTo(w / 2, h / 2);
    ctx.lineTo(-w / 2, h / 2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Text lines inside the paper
    ctx.shadowBlur = 4;
    ctx.beginPath();
    for (let i = 0; i < 3; i++) {
      const ly = -h * 0.12 + i * (s * 0.18);
      const lw = i === 2 ? w * 0.44 : w * 0.62;
      ctx.moveTo(-w * 0.31, ly);
      ctx.lineTo(-w * 0.31 + lw, ly);
    }
    ctx.stroke();
  } else if (icon.kind === 'cap') {
    // Graduation cap diamond top
    const rw = s * 0.68;
    const rh = s * 0.34;
    ctx.beginPath();
    ctx.moveTo(0, -rh);
    ctx.lineTo(rw, 0);
    ctx.lineTo(0, rh);
    ctx.lineTo(-rw, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Cap crown base
    ctx.beginPath();
    ctx.moveTo(-rw * 0.55, rh * 0.28);
    ctx.lineTo(-rw * 0.55, rh * 1.15);
    ctx.quadraticCurveTo(0, rh * 1.55, rw * 0.55, rh * 1.15);
    ctx.lineTo(rw * 0.55, rh * 0.28);
    ctx.stroke();

    // Tassel drop
    ctx.beginPath();
    ctx.moveTo(rw * 0.78, rh * 0.12);
    ctx.lineTo(rw * 0.78, rh * 1.15);
    ctx.stroke();
  } else if (icon.kind === 'uibox') {
    const w = s * 1.15;
    const h = s * 0.78;
    drawRoundedRectPath(ctx, -w / 2, -h / 2, w, h, s * 0.14);
    ctx.fill();
    ctx.stroke();

    // Header divider & content bars
    ctx.shadowBlur = 4;
    ctx.beginPath();
    ctx.moveTo(-w / 2, -h * 0.18);
    ctx.lineTo(w / 2, -h * 0.18);
    ctx.moveTo(-w * 0.32, h * 0.08);
    ctx.lineTo(w * 0.28, h * 0.08);
    ctx.moveTo(-w * 0.32, h * 0.28);
    ctx.lineTo(w * 0.1, h * 0.28);
    ctx.stroke();

    // Tiny status accent dot inside UI header
    ctx.fillStyle = `rgba(69, 204, 66, ${alpha * 0.9})`;
    ctx.beginPath();
    ctx.arc(-w * 0.34, -h * 0.34, s * 0.055, 0, Math.PI * 2);
    ctx.fill();
  } else {
    // Open glowing book
    const w = s * 0.54;
    const h = s * 0.72;
    ctx.beginPath();
    ctx.moveTo(0, -h * 0.38);
    ctx.quadraticCurveTo(-w * 0.55, -h * 0.55, -w, -h * 0.32);
    ctx.lineTo(-w, h * 0.45);
    ctx.quadraticCurveTo(-w * 0.55, h * 0.26, 0, h * 0.45);
    ctx.quadraticCurveTo(w * 0.55, h * 0.26, w, h * 0.45);
    ctx.lineTo(w, -h * 0.32);
    ctx.quadraticCurveTo(w * 0.55, -h * 0.55, 0, -h * 0.38);
    ctx.moveTo(0, -h * 0.38);
    ctx.lineTo(0, h * 0.45);
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();
}

export const EstudyMotionBackground: React.FC<EstudyMotionBackgroundProps> = ({
  intensity,
  onChangeIntensity,
  align = 'center',
  scrimMode = 'minimal',
  children,
}) => {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [brightness, setBrightness] = useState<number>(() => readStoredBrightness());

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const clampedIntensity = clampMotionIntensity(intensity);
  const clampedBrightness = clampBrightness(brightness);
  const brightnessFactor = clampedBrightness / 100;
  const dimOverlayStrength = Math.max(0.06, (100 - clampedBrightness) * 0.0082);
  const effectStrength = clampedIntensity / 100;
  const strengthRef = useRef(effectStrength);
  strengthRef.current = effectStrength;

  const handleBrightnessChange = (nextRaw: number) => {
    const next = clampBrightness(nextRaw);
    setBrightness(next);
    saveStoredBrightness(next);
  };

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mq.matches);
    const listener = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    mq.addEventListener?.('change', listener);
    return () => mq.removeEventListener?.('change', listener);
  }, []);

  // Interactive MCB Digital Ecosystem Canvas (sparks, emitted educational icons, binary/code particles, embers)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || prefersReducedMotion || typeof window === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let rafId = 0;
    let lastTime = performance.now();
    let sparkWaveTimer = 0;
    let iconSpawnTimer = 0;

    const codeLexicon = ['0', '1', '0', '1', '{ }', '</>', '[ ]', 'while', '01', '10', '∑'];
    const iconKinds: EducationalIconKind[] = ['paper', 'cap', 'uibox', 'book'];

    const sparks: SparkParticle[] = [];
    const icons: EmittedIcon[] = [];
    const tokens: AtmosphereToken[] = [];
    const embers: EmberParticle[] = [];

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = rect.width;
      height = rect.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (ro) ro.observe(canvas);
    window.addEventListener('resize', resize);

    const seedAtmosphere = () => {
      tokens.length = 0;
      for (let i = 0; i < 36; i++) {
        tokens.push({
          text: codeLexicon[i % codeLexicon.length],
          x: 0.22 + Math.random() * 0.68,
          y: 0.08 + Math.random() * 0.84,
          vy: -(0.0055 + Math.random() * 0.0095),
          vx: (Math.random() - 0.5) * 0.004,
          phase: Math.random() * Math.PI * 2,
          size: 10 + Math.random() * 4.5,
          alpha: 0.24 + Math.random() * 0.42,
        });
      }

      embers.length = 0;
      for (let i = 0; i < 22; i++) {
        embers.push({
          x: 0.04 + Math.random() * 0.92,
          y: 0.1 + Math.random() * 0.86,
          vx: (Math.random() - 0.35) * 0.008,
          vy: -(0.007 + Math.random() * 0.012),
          radius: 1.5 + Math.random() * 2.4,
          phase: Math.random() * Math.PI * 2,
          alpha: 0.35 + Math.random() * 0.5,
        });
      }
    };

    const spawnSparkBurst = (count: number, speedScale = 1) => {
      if (width <= 0 || height <= 0) return;
      const cx = width * CONTACT_X_RATIO;
      const cy = height * CONTACT_Y_RATIO;
      const hues: SparkParticle['hue'][] = ['cyan', 'ice', 'blue'];

      for (let i = 0; i < count; i++) {
        // Slightly bias upward & outward from the finger contact plane
        const angle = Math.random() * Math.PI * 2;
        const speed = (38 + Math.random() * 145) * speedScale * (width / 1440);
        sparks.push({
          x: cx + (Math.random() - 0.5) * 8,
          y: cy + (Math.random() - 0.5) * 8,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 10,
          life: 0,
          maxLife: 0.85 + Math.random() * 1.15,
          size: 1.2 + Math.random() * 2.1,
          hue: hues[i % hues.length],
          curve: (Math.random() - 0.5) * 0.9,
        });
      }
    };

    const spawnEducationalIcon = (initialProgress = 0) => {
      if (width <= 0 || height <= 0) return;
      // Radiate primarily up and outward across the creative digital sky (avoid covering far-left logo)
      const dirChoice = Math.random();
      const angle =
        dirChoice < 0.72
          ? -Math.PI * (0.08 + Math.random() * 0.62) // upper-right to upper-center fan
          : -Math.PI * (0.65 + Math.random() * 0.25); // upper-center-left gentle rise
      const dist = (0.14 + Math.random() * 0.22) * Math.min(width, height * 1.5);
      icons.push({
        kind: iconKinds[Math.floor(Math.random() * iconKinds.length)],
        startX: CONTACT_X_RATIO,
        startY: CONTACT_Y_RATIO,
        driftX: (Math.cos(angle) * dist) / Math.max(1, width),
        driftY: (Math.sin(angle) * dist - 0.04 * height) / Math.max(1, height),
        arcOffset: (Math.random() - 0.5) * 0.045,
        life: initialProgress * 7.2,
        maxLife: 6.8 + Math.random() * 2.8,
        baseSize: Math.max(18, Math.min(28, width * 0.0175)),
        tilt: (Math.random() - 0.5) * 0.22,
        tiltSpeed: (Math.random() - 0.5) * 0.055,
        accent: Math.random() < 0.28 ? 'green' : 'cyan',
      });
    };

    seedAtmosphere();
    spawnSparkBurst(16, 0.85);
    for (let i = 0; i < 6; i++) {
      spawnEducationalIcon(i / 6);
    }

    const render = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      if (document.hidden || width <= 0 || height <= 0) {
        rafId = window.requestAnimationFrame(render);
        return;
      }

      const amp = 0.2 + strengthRef.current * 0.9;
      ctx.clearRect(0, 0, width, height);

      // 1. Periodic electric-blue spark wave bursts from finger contact point
      sparkWaveTimer += dt;
      if (sparkWaveTimer >= 1.55) {
        sparkWaveTimer = 0;
        spawnSparkBurst(Math.round(10 + strengthRef.current * 14), 1);
      } else if (Math.random() < dt * (5 + strengthRef.current * 9)) {
        spawnSparkBurst(2, 0.72);
      }

      // Update & draw electric spark particles
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.life += dt;
        if (sp.life >= sp.maxLife) {
          sparks.splice(i, 1);
          continue;
        }
        const t = sp.life / sp.maxLife;
        const drag = Math.pow(0.28, dt);
        const perpX = -sp.vy * sp.curve * dt * 0.5;
        const perpY = sp.vx * sp.curve * dt * 0.5;
        const prevX = sp.x;
        const prevY = sp.y;
        sp.vx = sp.vx * drag + perpX;
        sp.vy = sp.vy * drag + perpY;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;

        const fade = Math.sin(Math.min(1, t * 4) * (Math.PI / 2)) * Math.pow(1 - t, 1.35);
        const alpha = Math.min(1, fade * 0.95 * amp);

        ctx.strokeStyle =
          sp.hue === 'ice'
            ? `rgba(224, 242, 254, ${alpha})`
            : sp.hue === 'cyan'
              ? `rgba(56, 189, 248, ${alpha})`
              : `rgba(96, 165, 250, ${alpha})`;
        ctx.lineWidth = sp.size * (1 - t * 0.4);
        ctx.shadowColor = `rgba(56, 189, 248, ${alpha * 0.85})`;
        ctx.shadowBlur = 10;

        ctx.beginPath();
        ctx.moveTo(prevX - sp.vx * dt * 1.4, prevY - sp.vy * dt * 1.4);
        ctx.lineTo(sp.x, sp.y);
        ctx.stroke();
      }
      ctx.restore();

      // 2. Glowing emitted educational & UI icons rising out of the spark
      iconSpawnTimer += dt;
      const targetIcons = Math.round(5 + strengthRef.current * 5);
      if (iconSpawnTimer >= 1.15 && icons.length < targetIcons) {
        iconSpawnTimer = 0;
        spawnEducationalIcon(0);
      }

      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (let i = icons.length - 1; i >= 0; i--) {
        const ic = icons[i];
        ic.life += dt;
        if (ic.life >= ic.maxLife) {
          icons.splice(i, 1);
          continue;
        }
        const t = ic.life / ic.maxLife;
        // Smooth ease-out curve from contact point into the atmosphere
        const ease = 1 - Math.pow(1 - t, 2.1);
        const px =
          (ic.startX + ic.driftX * ease + Math.sin(t * Math.PI) * ic.arcOffset) * width;
        const py = (ic.startY + ic.driftY * ease) * height;
        ic.tilt += ic.tiltSpeed * dt;

        const fadeIn = Math.min(1, t / 0.16);
        const fadeOut = t > 0.72 ? Math.max(0, 1 - (t - 0.72) / 0.28) : 1;
        const alpha = fadeIn * fadeOut * Math.min(0.85, 0.35 + strengthRef.current * 0.55);
        const scale = 0.42 + ease * 0.62;

        drawEducationalIcon(ctx, ic, px, py, scale, alpha);
      }
      ctx.restore();

      // 3. Soft floating binary digits & code snippet particles
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const tk of tokens) {
        tk.y += tk.vy * dt;
        tk.x += tk.vx * dt + Math.sin(now * 0.0007 + tk.phase) * 0.00004;
        if (tk.y < 0.06) {
          tk.y = 0.92;
          tk.x = 0.22 + Math.random() * 0.68;
        }
        const pulse = 0.55 + 0.45 * Math.sin(now * 0.0014 + tk.phase);
        const alpha = tk.alpha * pulse * Math.min(0.95, 0.3 + strengthRef.current * 0.65);

        ctx.font = `600 ${tk.size.toFixed(1)}px "JetBrains Mono", ui-monospace, monospace`;
        ctx.fillStyle = `rgba(186, 230, 253, ${alpha.toFixed(3)})`;
        ctx.fillText(tk.text, tk.x * width, tk.y * height);
      }
      ctx.restore();

      // 4. Warm breathing atmospheric embers
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (const em of embers) {
        em.y += em.vy * dt;
        em.x += em.vx * dt + Math.sin(now * 0.001 + em.phase) * 0.00007;
        if (em.y < -0.02 || em.x > 1.02 || em.x < -0.02) {
          em.y = 0.96 + Math.random() * 0.04;
          em.x = 0.05 + Math.random() * 0.9;
        }
        const flicker = 0.55 + 0.45 * Math.sin(now * 0.0028 + em.phase);
        const alpha = em.alpha * flicker * Math.min(1, 0.32 + strengthRef.current * 0.68);
        const ex = em.x * width;
        const ey = em.y * height;

        const grad = ctx.createRadialGradient(ex, ey, 0, ex, ey, em.radius * 3.2);
        grad.addColorStop(0, `rgba(253, 224, 71, ${alpha})`);
        grad.addColorStop(0.45, `rgba(249, 115, 22, ${alpha * 0.72})`);
        grad.addColorStop(1, 'rgba(249, 115, 22, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(ex, ey, em.radius * 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      rafId = window.requestAnimationFrame(render);
    };

    rafId = window.requestAnimationFrame(render);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      ro?.disconnect();
    };
  }, [prefersReducedMotion]);

  const placementClass =
    align === 'center'
      ? 'items-center justify-center'
      : 'items-center lg:items-end justify-center';

  return (
    <div
      className="relative min-h-screen w-full overflow-x-hidden overflow-y-auto flex flex-col justify-center"
      style={{
        background: 'linear-gradient(135deg, #02112B 0%, #052B66 52%, #06316E 100%)',
      }}
    >
      {/* Fixed Non-Interactive MCB Interactive Scene Viewport */}
      <div
        aria-hidden="true"
        className="fixed inset-0 z-0 pointer-events-none select-none overflow-hidden"
      >
        {/* Slow Cinematic Camera Drift Container */}
        <div
          className={`absolute inset-0 ${prefersReducedMotion ? '' : 'estudy-camera-drift'}`}
        >
            {/* Aspect-locked 2752:1536 stage so every effect aligns 1:1 with MCB.jpg pixels */}
            <div
              className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
              style={{
                width: `max(100vw, calc(100vh * ${MCB_WIDTH} / ${MCB_HEIGHT}))`,
                height: `max(100vh, calc(100vw * ${MCB_HEIGHT} / ${MCB_WIDTH}))`,
              }}
            >
              {/* Layer 1: Master Course Builder High-Res Artwork (user-adjustable brightness) */}
              <img
                src={MCB_BACKDROP_SRC}
                alt="eStudy Master Course Builder interactive scene"
                referrerPolicy="no-referrer"
                className="w-full h-full object-fill select-none transition-[filter] duration-150 ease-out"
                style={{ filter: `brightness(${brightnessFactor.toFixed(2)}) contrast(1.06)` }}
                draggable={false}
              />

              {/* Layer 2: Subtle Blue Circuitry & Digital Network Light Pulses */}
              <svg
                className="absolute inset-0 w-full h-full"
                viewBox={`0 0 ${MCB_WIDTH} ${MCB_HEIGHT}`}
                fill="none"
                style={{
                  opacity: prefersReducedMotion ? 0.28 : 0.2 + effectStrength * 0.55,
                  mixBlendMode: 'screen',
                }}
              >
                <defs>
                  <linearGradient id="mcbCircuitBeam" x1="0%" y1="100%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#0284C7" stopOpacity="0.1" />
                    <stop offset="50%" stopColor="#38BDF8" stopOpacity="0.95" />
                    <stop offset="85%" stopColor="#BAE6FD" stopOpacity="1" />
                    <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.15" />
                  </linearGradient>
                  <linearGradient id="mcbNodeLink" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.15" />
                    <stop offset="50%" stopColor="#7DD3FC" stopOpacity="0.85" />
                    <stop offset="100%" stopColor="#45CC42" stopOpacity="0.45" />
                  </linearGradient>
                  <filter id="mcbCircuitGlow" x="-20%" y="-20%" width="140%" height="140%">
                    <feGaussianBlur stdDeviation="4.5" result="blur" />
                    <feMerge>
                      <feMergeNode in="blur" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>
                </defs>

                {/* Robotic Forearm -> Index Finger Circuitry Conduit */}
                <g filter="url(#mcbCircuitGlow)" stroke="url(#mcbCircuitBeam)" strokeLinecap="round">
                  <path
                    d="M 110 1475 C 330 1280, 565 1100, 790 935 C 930 832, 1085 752, 1215 745 C 1295 740, 1352 768, 1392 799"
                    strokeWidth="4"
                    strokeDasharray="120 260"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow'}
                  />
                  <path
                    d="M 24 1345 C 270 1165, 515 1015, 760 945 C 895 908, 995 885, 1135 882"
                    strokeWidth="2.8"
                    strokeDasharray="90 220"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow-slow'}
                  />
                  {/* Secondary robotic knuckle & thumb conduits */}
                  <path
                    d="M 815 975 C 945 942, 1070 960, 1228 1045"
                    strokeWidth="2.4"
                    strokeDasharray="70 180"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow'}
                  />
                  <path
                    d="M 650 1110 C 785 1075, 920 1115, 1090 1102"
                    strokeWidth="2.2"
                    strokeDasharray="65 190"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow-slow'}
                  />
                </g>

                {/* Subtle Digital Node Network Lines & Pulsing Nodes */}
                <g stroke="url(#mcbNodeLink)" strokeWidth="2" filter="url(#mcbCircuitGlow)">
                  <path
                    d="M 1392 799 C 1445 645, 1520 515, 1625 435 L 1885 385 L 2120 390"
                    strokeDasharray="110 210"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow'}
                  />
                  <path
                    d="M 1392 799 C 1525 715, 1715 620, 1955 595 L 2150 620"
                    strokeDasharray="95 225"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow-slow'}
                  />
                  <path
                    d="M 1118 625 C 1225 565, 1315 640, 1392 799"
                    strokeDasharray="80 180"
                    className={prefersReducedMotion ? '' : 'estudy-circuit-flow'}
                  />
                </g>

                {/* Breathing Digital Nodes */}
                <g fill="#7DD3FC" filter="url(#mcbCircuitGlow)">
                  <circle cx="1062" cy="752" r="7" className={prefersReducedMotion ? '' : 'estudy-node-glow'} />
                  <circle cx="1220" cy="744" r="6" className={prefersReducedMotion ? '' : 'estudy-node-glow'} />
                  <circle cx="1625" cy="435" r="7" className={prefersReducedMotion ? '' : 'estudy-node-glow'} />
                  <circle cx="1885" cy="385" r="8" className={prefersReducedMotion ? '' : 'estudy-node-glow'} />
                  <circle cx="1955" cy="595" r="8" className={prefersReducedMotion ? '' : 'estudy-node-glow'} />
                  <circle cx="2150" cy="620" r="7" fill="#6EE7B7" className={prefersReducedMotion ? '' : 'estudy-node-glow'} />
                </g>
              </svg>

              {/* Layer 3A: Intense Central Contact Spark Core & Expanding Electric-Blue Wave Rings */}
              <div
                style={{
                  opacity:
                    (prefersReducedMotion ? 0.42 : 0.28 + effectStrength * 0.48) *
                    (0.45 + brightnessFactor * 0.55),
                  mixBlendMode: 'screen',
                }}
              >
                {/* Wide Electric-Blue Corona Pulse */}
                <div
                  className={`absolute rounded-full ${prefersReducedMotion ? '' : 'estudy-spark-pulse'}`}
                  style={{
                    left: `${CONTACT_X_RATIO * 100}%`,
                    top: `${CONTACT_Y_RATIO * 100}%`,
                    width: '15%',
                    aspectRatio: '1 / 1',
                    transform: 'translate(-50%, -50%)',
                    background:
                      'radial-gradient(circle, rgba(224,247,255,0.72) 0%, rgba(56,189,248,0.5) 28%, rgba(14,165,233,0.16) 56%, rgba(14,165,233,0) 76%)',
                    filter: 'blur(8px)',
                  }}
                />

                {/* Tight Hot Core Flare */}
                <div
                  className={`absolute rounded-full ${prefersReducedMotion ? '' : 'estudy-spark-pulse'}`}
                  style={{
                    left: `${CONTACT_X_RATIO * 100}%`,
                    top: `${CONTACT_Y_RATIO * 100}%`,
                    width: '4.2%',
                    aspectRatio: '1 / 1',
                    transform: 'translate(-50%, -50%)',
                    animationDelay: '-1.2s',
                    background:
                      'radial-gradient(circle, rgba(255,255,255,0.85) 0%, rgba(186,230,253,0.72) 42%, rgba(56,189,248,0) 75%)',
                  }}
                />

                {/* Staggered Expanding Electric-Blue Wave Rings */}
                {!prefersReducedMotion &&
                  [0, 1.4, 2.8].map(delay => (
                    <div
                      key={delay}
                      className="absolute rounded-full estudy-shockwave"
                      style={{
                        left: `${CONTACT_X_RATIO * 100}%`,
                        top: `${CONTACT_Y_RATIO * 100}%`,
                        width: '11%',
                        aspectRatio: '1 / 1',
                        animationDelay: `${delay}s`,
                        border: '1.5px solid rgba(125, 211, 252, 0.56)',
                        boxShadow:
                          '0 0 14px 1px rgba(56, 189, 248, 0.32), inset 0 0 10px rgba(186, 230, 253, 0.24)',
                      }}
                    />
                  ))}
              </div>

              {/* Layer 3B: Soft Periodic Light Shimmer Across "eSTUDY" & "Master Course Builder" */}
              <div
                className="absolute overflow-hidden"
                style={{
                  left: '6.2%',
                  top: '11.2%',
                  width: '34.5%',
                  height: '24.5%',
                  mixBlendMode: 'screen',
                  opacity: prefersReducedMotion ? 0.18 : 0.22 + effectStrength * 0.45,
                  WebkitMaskImage:
                    'radial-gradient(ellipse 68% 64% at 48% 50%, rgba(0,0,0,1) 36%, rgba(0,0,0,0) 96%)',
                  maskImage:
                    'radial-gradient(ellipse 68% 64% at 48% 50%, rgba(0,0,0,1) 36%, rgba(0,0,0,0) 96%)',
                }}
              >
                <div
                  className={`absolute inset-0 ${prefersReducedMotion ? '' : 'estudy-logo-breathe'}`}
                  style={{
                    background:
                      'radial-gradient(ellipse 65% 55% at 48% 48%, rgba(125,211,252,0.16) 0%, rgba(69,204,66,0.08) 45%, transparent 78%)',
                  }}
                />
                {!prefersReducedMotion && (
                  <div
                    className="absolute -inset-y-6 left-0 w-1/2 estudy-logo-shimmer"
                    style={{
                      background:
                        'linear-gradient(105deg, transparent 15%, rgba(186,230,253,0.14) 42%, rgba(255,255,255,0.28) 50%, rgba(134,239,172,0.12) 58%, transparent 85%)',
                      filter: 'blur(6px)',
                    }}
                  />
                )}
              </div>

              {/* Layer 4: Foreground Depth Canvas (Sparks, Emitted Educational Icons, Binary & Embers) */}
              <div className="absolute inset-0">
                <canvas
                  ref={canvasRef}
                  className="w-full h-full block"
                />
              </div>
            </div>
          </div>

        {scrimMode === 'minimal' ? (
          <div
            className="absolute inset-0 transition-opacity duration-150 ease-out"
            style={{
              background: `radial-gradient(ellipse 38% 22% at 94% 4%, rgba(2,14,36,0.42) 0%, transparent 100%), linear-gradient(180deg, rgba(2,12,32,${dimOverlayStrength.toFixed(
                3
              )}) 0%, rgba(2,12,32,${(dimOverlayStrength * 0.72).toFixed(
                3
              )}) 50%, rgba(2,10,28,${Math.min(0.8, dimOverlayStrength * 1.15).toFixed(3)}) 100%)`,
            }}
          />
        ) : (
          <>
            <div
              className="hidden lg:block absolute inset-0"
              style={{
                background:
                  'linear-gradient(90deg, rgba(2,16,42,0) 38%, rgba(2,18,46,0.28) 64%, rgba(2,14,36,0.58) 100%)',
              }}
            />
            <div
              className="lg:hidden absolute inset-0"
              style={{
                background:
                  'radial-gradient(circle at 50% 45%, rgba(2,16,42,0.38) 0%, rgba(2,14,36,0.68) 100%)',
              }}
            />
          </>
        )}
      </div>

      {/* Foreground Interface */}
      <div
        className={`relative z-10 w-full flex flex-col ${placementClass} ${
          scrimMode === 'minimal' ? 'min-h-screen pointer-events-none' : 'p-4 sm:p-6 lg:pr-10 xl:pr-16 pb-20'
        }`}
      >
        {children}
      </div>

      {/* Discreet Bottom-Right Motion & Brightness Controls */}
      <div className="fixed bottom-4 right-4 z-30 flex flex-col items-end gap-2">
        {settingsOpen && (
          <div
            role="dialog"
            aria-label="Front Page Motion and Brightness Settings"
            className="w-80 bg-white/95 backdrop-blur-md border border-slate-200 rounded-xl shadow-xl p-4 space-y-4 text-slate-900"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
              <span className="text-xs font-bold text-[#052B66]">
                Display &amp; Motion Controls
              </span>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                aria-label="Close display controls"
                className="p-1 text-slate-400 hover:text-[#052B66] rounded cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Page Brightness Increase / Decrease Bar */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Sun className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                  <span className="text-xs font-bold text-[#052B66]">
                    Page Brightness
                  </span>
                </div>
                <span className="text-xs font-bold text-[#052B66] bg-[#45CC42]/20 px-2 py-0.5 rounded tabular-nums">
                  {clampedBrightness}%
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleBrightnessChange(clampedBrightness - BRIGHTNESS_STEP)}
                  disabled={clampedBrightness <= MIN_BRIGHTNESS}
                  aria-label="Decrease brightness"
                  className="w-7 h-7 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 flex items-center justify-center text-[#052B66] cursor-pointer shrink-0"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <label htmlFor="auth-page-brightness-slider" className="sr-only">
                  Page Brightness ({clampedBrightness}%)
                </label>
                <input
                  id="auth-page-brightness-slider"
                  type="range"
                  min={MIN_BRIGHTNESS}
                  max={MAX_BRIGHTNESS}
                  step={BRIGHTNESS_STEP}
                  value={clampedBrightness}
                  onChange={e => handleBrightnessChange(Number(e.target.value))}
                  aria-valuetext={`${clampedBrightness}%`}
                  className="flex-1 accent-[#45CC42] cursor-pointer h-2 bg-slate-200 rounded-lg"
                />
                <button
                  type="button"
                  onClick={() => handleBrightnessChange(clampedBrightness + BRIGHTNESS_STEP)}
                  disabled={clampedBrightness >= MAX_BRIGHTNESS}
                  aria-label="Increase brightness"
                  className="w-7 h-7 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 flex items-center justify-center text-[#052B66] cursor-pointer shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex justify-between text-[10px] font-medium text-slate-500 tabular-nums px-9">
                <span>30%</span>
                <span>55%</span>
                <span>75%</span>
                <span>100%</span>
              </div>
            </div>

            {/* Motion Intensity Bar */}
            <div className="space-y-1.5 pt-2 border-t border-slate-100">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[#052B66]">
                  Scene Motion Intensity
                </span>
                <span className="text-xs font-bold text-[#052B66] bg-[#45CC42]/20 px-2 py-0.5 rounded tabular-nums">
                  {clampedIntensity}%
                </span>
              </div>

              <label htmlFor="auth-motion-intensity-slider" className="sr-only">
                Scene Motion Intensity ({clampedIntensity}%)
              </label>
              <input
                id="auth-motion-intensity-slider"
                type="range"
                min={MIN_MOTION_INTENSITY}
                max={MAX_MOTION_INTENSITY}
                step={MOTION_INTENSITY_STEP}
                value={clampedIntensity}
                onChange={e => onChangeIntensity(clampMotionIntensity(e.target.value))}
                aria-valuetext={`${clampedIntensity}%`}
                className="w-full accent-[#45CC42] cursor-pointer h-2 bg-slate-200 rounded-lg"
              />
              <div className="flex justify-between text-[10px] font-medium text-slate-500 tabular-nums">
                <span>15%</span>
                <span>45%</span>
                <span>75%</span>
                <span>100%</span>
              </div>
            </div>

            {prefersReducedMotion && (
              <p className="text-[11px] text-slate-600 bg-slate-100 rounded-lg px-2.5 py-1.5 leading-snug">
                Reduced motion is active on your device; displaying static Master Course Builder backdrop.
              </p>
            )}
          </div>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSettingsOpen(v => !v)}
            aria-expanded={settingsOpen}
            aria-label="Adjust page brightness"
            className="px-2.5 py-2 rounded-xl bg-[#041D47]/85 hover:bg-[#052B66] backdrop-blur-md border border-sky-300/30 shadow-lg text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer transition-all whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-[#45CC42]"
          >
            <Sun className="w-3.5 h-3.5 text-amber-300" />
            <span className="hidden sm:inline">Brightness</span>
            <span className="font-mono font-bold tabular-nums text-sky-200">
              {clampedBrightness}%
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSettingsOpen(v => !v)}
            aria-expanded={settingsOpen}
            aria-label="Adjust scene motion intensity"
            className="px-3 py-2 rounded-xl bg-[#041D47]/85 hover:bg-[#052B66] backdrop-blur-md border border-sky-300/30 shadow-lg text-xs font-semibold text-white flex items-center gap-2 cursor-pointer transition-all whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-[#45CC42]"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-[#45CC42]" />
            <span className="hidden sm:inline">Motion</span>
            <span className="font-mono font-bold tabular-nums text-sky-200">{clampedIntensity}%</span>
          </button>
        </div>
      </div>
    </div>
  );
};
