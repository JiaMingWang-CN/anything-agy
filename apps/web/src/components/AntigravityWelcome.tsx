import { useEffect, useRef } from 'react';
import { FolderPlus, Loader2 } from 'lucide-react';

/**
 * Official Google Antigravity logo path (viewBox 0 0 24 24).
 */
const ANTIGRAVITY_LOGO_PATH =
  'M19.94 20.59c1.09.82 2.73.27 1.23-1.23C16.67 15 17.62 3 12.03 3S7.39 15 2.89 19.36c-1.64 1.64.14 2.05 1.23 1.23c4.23-2.86 3.95-7.91 7.91-7.91s3.68 5.05 7.91 7.91';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Particle {
  /** Base position in CSS pixels */
  bx: number;
  by: number;
  /** Normalized position within logo bounding box [0, 1] */
  nx: number;
  ny: number;
  /** Edge coverage [0..1] from rasterized logo */
  coverage: number;
  /** Precomputed official Antigravity brand color at this coordinate */
  color: Rgb;
  /** Deterministic phase offset for restrained ambient flow */
  phase: number;
  /** Current smoothed color reveal intensity [0..1] */
  colorMix: number;
}

/**
 * Official Google / Antigravity 4-color gradient anchors across the arch:
 * Red (upper-left) -> Yellow (lower-left) -> Green (lower-right) -> Blue (upper-right).
 */
const BRAND_ANCHORS: ReadonlyArray<{ x: number; y: number; color: Rgb }> = [
  { x: 0.28, y: 0.24, color: { r: 234, g: 67, b: 53 } }, // #EA4335 Red
  { x: 0.16, y: 0.80, color: { r: 251, g: 188, b: 5 } }, // #FBBC05 Yellow
  { x: 0.82, y: 0.80, color: { r: 52, g: 168, b: 83 } }, // #34A853 Green
  { x: 0.72, y: 0.24, color: { r: 66, g: 133, b: 244 } }, // #4285F4 Blue
];

const GRAY_BASE: Rgb = { r: 192, g: 198, b: 208 };

function sampleBrandColor(nx: number, ny: number): Rgb {
  let wSum = 0;
  let r = 0;
  let g = 0;
  let b = 0;

  for (const anchor of BRAND_ANCHORS) {
    const dx = nx - anchor.x;
    const dy = ny - anchor.y;
    const distSq = dx * dx + dy * dy;
    // Soft Gaussian falloff for smooth, vibrant official 4-color transitions
    const w = Math.exp(-distSq / 0.18);
    wSum += w;
    r += anchor.color.r * w;
    g += anchor.color.g * w;
    b += anchor.color.b * w;
  }

  if (wSum <= 0) {
    return BRAND_ANCHORS[3]!.color;
  }

  return {
    r: Math.round(r / wSum),
    g: Math.round(g / wSum),
    b: Math.round(b / wSum),
  };
}

function buildLogoParticles(width: number, height: number): {
  particles: Particle[];
  cellSize: number;
  revealRadius: number;
  buttonY: number;
} {
  if (
    width <= 0 ||
    height <= 0 ||
    typeof document === 'undefined' ||
    typeof Path2D === 'undefined'
  ) {
    return { particles: [], cellSize: 5, revealRadius: 140, buttonY: height * 0.68 };
  }

  const offscreen = document.createElement('canvas');
  const sampleSize = 240;
  offscreen.width = sampleSize;
  offscreen.height = sampleSize;
  const offCtx = offscreen.getContext('2d', { willReadFrequently: true });
  if (!offCtx) {
    return { particles: [], cellSize: 5, revealRadius: 140, buttonY: height * 0.68 };
  }

  const scale = sampleSize / 24;
  offCtx.clearRect(0, 0, sampleSize, sampleSize);
  offCtx.save();
  offCtx.scale(scale, scale);
  offCtx.fillStyle = '#000000';
  offCtx.fill(new Path2D(ANTIGRAVITY_LOGO_PATH));
  offCtx.restore();

  const imgData = offCtx.getImageData(0, 0, sampleSize, sampleSize).data;

  const logoSize = Math.max(220, Math.min(width * 0.64, height * 0.72, 520));
  const step = Math.max(7, Math.min(10, Math.round(logoSize / 48)));
  const cellSize = Math.max(4, step - 3);
  const originX = (width - logoSize) / 2;
  const originY = (height - logoSize) / 2 - Math.min(18, height * 0.025);
  // Position the action button in the open lower arch between the two legs of the logo
  const buttonY = originY + logoSize * 0.785;

  const particles: Particle[] = [];
  const cols = Math.floor(logoSize / step);
  const rows = Math.floor(logoSize / step);

  for (let row = 0; row <= rows; row++) {
    for (let col = 0; col <= cols; col++) {
      const nx = col / Math.max(1, cols);
      const ny = row / Math.max(1, rows);
      const sx = Math.min(sampleSize - 1, Math.floor(nx * sampleSize));
      const sy = Math.min(sampleSize - 1, Math.floor(ny * sampleSize));
      const alpha = imgData[(sy * sampleSize + sx) * 4 + 3] ?? 0;

      if (alpha < 48) {
        continue;
      }

      const coverage = Math.min(1, alpha / 255);
      const bx = originX + col * step;
      const by = originY + row * step;
      const phase = nx * 4.2 + ny * 3.1 + ((col * 17 + row * 31) % 13) * 0.12;

      particles.push({
        bx,
        by,
        nx,
        ny,
        coverage,
        color: sampleBrandColor(nx, ny),
        phase,
        colorMix: 0,
      });
    }
  }

  return {
    particles,
    cellSize,
    revealRadius: Math.max(115, Math.min(175, logoSize * 0.32)),
    buttonY,
  };
}

export interface AntigravityWelcomeProps {
  hasProfile: boolean;
  /** False until profiles are loaded; hides the CTA to avoid flashing the wrong button. */
  ready?: boolean;
  busy?: boolean;
  onStartNewConversation: () => void;
  onCreateFirstProfile: () => void;
}

export function AntigravityWelcome({
  hasProfile,
  ready = true,
  busy = false,
  onStartNewConversation,
  onCreateFirstProfile,
}: AntigravityWelcomeProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const buttonWrapperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas || typeof Path2D === 'undefined') return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let particles: Particle[] = [];
    let cellSize = 5;
    let revealRadius = 140;

    const pointer = { x: -9999, y: -9999, active: false };
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const rebuild = () => {
      const rect = container.getBoundingClientRect();
      width = Math.max(1, Math.floor(rect.width));
      height = Math.max(1, Math.floor(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      const built = buildLogoParticles(width, height);
      particles = built.particles;
      cellSize = built.cellSize;
      revealRadius = built.revealRadius;
      if (buttonWrapperRef.current) {
        buttonWrapperRef.current.style.top = `${Math.round(built.buttonY)}px`;
      }
    };

    const handlePointerMove = (ev: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      pointer.x = ev.clientX - rect.left;
      pointer.y = ev.clientY - rect.top;
      pointer.active = true;
    };

    const handlePointerLeave = () => {
      pointer.active = false;
    };

    const renderFrame = (now: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const t = prefersReducedMotion ? 0 : now * 0.00065;
      const radiusSq = revealRadius * revealRadius;

      for (let i = 0; i < particles.length; i++) {
        const p = particles[i]!;

        // Subtle, restrained ambient flow (gentle upward/diagonal wave drift)
        const flowX = prefersReducedMotion
          ? 0
          : Math.sin(t + p.phase) * 1.15 + Math.cos(t * 0.65 + p.ny * 4.5) * 0.55;
        const flowY = prefersReducedMotion
          ? 0
          : Math.cos(t * 0.85 + p.phase * 0.9) * 1.35 + Math.sin(t * 0.55 - p.nx * 3.8) * 0.45;

        const px = p.bx + flowX;
        const py = p.by + flowY;

        // Smooth radial color reveal around cursor
        let targetMix = 0;
        if (pointer.active) {
          const dx = px - pointer.x;
          const dy = py - pointer.y;
          const distSq = dx * dx + dy * dy;
          if (distSq < radiusSq) {
            const norm = 1 - Math.sqrt(distSq) / revealRadius;
            // Smoothstep curve for soft chromatic halo
            targetMix = norm * norm * (3 - 2 * norm);
          }
        }

        // Fast, responsive color bloom; gentle restrained fade back to gray
        const ease = targetMix > p.colorMix ? 0.2 : 0.075;
        p.colorMix += (targetMix - p.colorMix) * ease;
        if (p.colorMix < 0.003) {
          p.colorMix = 0;
        }

        const mix = p.colorMix;
        const r = Math.round(GRAY_BASE.r + (p.color.r - GRAY_BASE.r) * mix);
        const g = Math.round(GRAY_BASE.g + (p.color.g - GRAY_BASE.g) * mix);
        const b = Math.round(GRAY_BASE.b + (p.color.b - GRAY_BASE.b) * mix);

        // Restrained breathing shimmer in opacity
        const shimmer = prefersReducedMotion ? 0 : Math.sin(t * 1.1 + p.phase * 1.2) * 0.06;
        const baseAlpha = (0.48 + shimmer + mix * 0.46) * p.coverage;
        const alpha = Math.max(0.12, Math.min(0.96, baseAlpha));

        const size = cellSize + mix * 0.7;
        const half = size * 0.5;

        ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
        ctx.fillRect(px - half, py - half, size, size);
      }

      rafId = window.requestAnimationFrame(renderFrame);
    };

    rebuild();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        rebuild();
      });
      resizeObserver.observe(container);
    }

    container.addEventListener('pointermove', handlePointerMove, { passive: true });
    container.addEventListener('pointerleave', handlePointerLeave);
    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerleave', handlePointerLeave);
    };
  }, []);

  return (
    <div
      ref={containerRef}
      data-testid="antigravity-welcome"
      className="relative flex flex-1 items-center justify-center overflow-hidden bg-white select-none"
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full"
      />

      <div
        ref={buttonWrapperRef}
        className="pointer-events-none absolute top-[68%] left-1/2 z-10 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center"
      >
        {!ready ? null : hasProfile ? (
          <button
            type="button"
            disabled={busy}
            onClick={onStartNewConversation}
            className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-[#111827] px-6 py-2.5 text-sm font-medium text-white shadow-[0_8px_24px_rgba(15,23,42,0.14)] transition hover:bg-[#1F2937] hover:shadow-[0_10px_28px_rgba(15,23,42,0.18)] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <FolderPlus className="h-4 w-4" />
            )}
            <span>{busy ? '选择文件夹中...' : '开始新对话'}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={onCreateFirstProfile}
            className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-[#111827] px-6 py-2.5 text-sm font-medium text-white shadow-[0_8px_24px_rgba(15,23,42,0.14)] transition hover:bg-[#1F2937] hover:shadow-[0_10px_28px_rgba(15,23,42,0.18)] active:scale-[0.99]"
          >
            <span>创建第一个 Profile</span>
          </button>
        )}
      </div>
    </div>
  );
}
