// Lightweight, gentle falling snow canvas for the Songspot BG Christmas theme
export function createSnowEffect(canvas) {
  if (!canvas) return { start() {}, stop() {} };
  const ctx = canvas.getContext('2d');
  if (!ctx) return { start() {}, stop() {} };

  let running = false;
  let rafId = null;
  let width = 0;
  let height = 0;
  let flakes = [];
  let lastTime = 0;

  const prefersReduced = () =>
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

  function makeFlake(randomY = false) {
    const depth = 0.4 + Math.random() * 0.9; // parallax depth
    return {
      x: Math.random() * Math.max(width, 320),
      y: randomY ? Math.random() * Math.max(height, 480) : -8 - Math.random() * 40,
      r: (1.0 + Math.random() * 2.1) * (0.7 + depth * 0.35),
      vy: (14 + Math.random() * 22) * depth,
      vx: (Math.random() - 0.5) * 9,
      phase: Math.random() * Math.PI * 2,
      swayAmp: 6 + Math.random() * 14,
      swayFreq: 0.4 + Math.random() * 0.65,
      alpha: 0.18 + Math.random() * 0.46,
      sparkle: Math.random() < 0.16
    };
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const targetCount = width <= 640 ? 28 : width <= 1120 ? 38 : 52;
    if (flakes.length < targetCount) {
      while (flakes.length < targetCount) flakes.push(makeFlake(true));
    } else if (flakes.length > targetCount) {
      flakes.length = targetCount;
    }
  }

  function drawFrame(dtSec, nowSec) {
    ctx.clearRect(0, 0, width, height);
    for (const f of flakes) {
      if (dtSec > 0) {
        f.y += f.vy * dtSec;
        f.x += (f.vx + Math.sin(nowSec * f.swayFreq + f.phase) * f.swayAmp) * dtSec;
        if (f.y > height + 10) {
          f.y = -8;
          f.x = Math.random() * width;
        }
        if (f.x < -12) f.x = width + 10;
        else if (f.x > width + 12) f.x = -10;
      }

      const twinkle = f.sparkle ? (0.72 + 0.28 * Math.sin(nowSec * 3.1 + f.phase)) : 1;
      const a = f.alpha * twinkle;

      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fillStyle = f.sparkle
        ? `rgba(255, 246, 224, ${a.toFixed(3)})`
        : `rgba(225, 242, 255, ${a.toFixed(3)})`;
      ctx.fill();

      if (f.sparkle && f.r >= 1.9) {
        const arm = f.r * 2.1;
        ctx.strokeStyle = `rgba(255, 244, 214, ${(a * 0.55).toFixed(3)})`;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(f.x - arm, f.y);
        ctx.lineTo(f.x + arm, f.y);
        ctx.moveTo(f.x, f.y - arm);
        ctx.lineTo(f.x, f.y + arm);
        ctx.stroke();
      }
    }
  }

  function tick(ts) {
    if (!running) return;
    if (document.visibilityState === 'hidden') {
      lastTime = ts;
      rafId = requestAnimationFrame(tick);
      return;
    }
    const dtSec = lastTime ? Math.min(0.05, (ts - lastTime) / 1000) : 0.016;
    lastTime = ts;
    drawFrame(dtSec, ts / 1000);
    rafId = requestAnimationFrame(tick);
  }

  const onResize = () => {
    if (!running) return;
    resize();
    if (prefersReduced()) drawFrame(0, 0);
  };

  function start() {
    if (running) return;
    running = true;
    canvas.hidden = false;
    resize();
    window.addEventListener('resize', onResize, { passive: true });
    if (prefersReduced()) {
      drawFrame(0, 0);
      return;
    }
    lastTime = 0;
    rafId = requestAnimationFrame(tick);
  }

  function stop() {
    if (!running) {
      canvas.hidden = true;
      return;
    }
    running = false;
    window.removeEventListener('resize', onResize);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    ctx.clearRect(0, 0, width, height);
    canvas.hidden = true;
  }

  return { start, stop };
}

// Traditional draped miniature C7 vintage glass Christmas string lights (100% wire-attached SVG swags)
const TRADITIONAL_BULBS = [
  { key: 'red',    top: '#f0646e', mid: '#c92331', tip: '#7a0d17', core: '#ffebe0', glow: '#e82a3a' },
  { key: 'gold',   top: '#fae69e', mid: '#d99514', tip: '#8c5004', core: '#fffbe6', glow: '#e8aa1e' },
  { key: 'green',  top: '#6de3a0', mid: '#179e52', tip: '#094d27', core: '#e6ffef', glow: '#1ec468' },
  { key: 'blue',   top: '#7ec0f2', mid: '#2272d4', tip: '#0d3678', core: '#e6f4ff', glow: '#3388eb' },
  { key: 'orange', top: '#f2b572', mid: '#d46219', tip: '#802d05', core: '#fff0db', glow: '#e37024' }
];

// Exact points along quadratic Bezier M 0,3 Q 160,22 320,3 -> x = 320*t, y = 3 + 38*t*(1-t)
const SWAG_LAMP_SLOTS = [
  { x: 57.6,  y: 8.61,  tilt: -5 },
  { x: 160.0, y: 12.50, tilt: 0 },
  { x: 262.4, y: 8.61,  tilt: 5 }
];

export function renderChristmasLights(container) {
  if (!container || container.dataset.built === '1') return;
  container.dataset.built = '1';

  const defsSvg = `
    <svg class="xmas-defs" width="0" height="0" aria-hidden="true">
      <defs>
        ${TRADITIONAL_BULBS.map((c) => `
          <radialGradient id="xmasBulb-${c.key}" cx="42%" cy="32%" r="68%">
            <stop offset="0%" stop-color="${c.top}" />
            <stop offset="54%" stop-color="${c.mid}" />
            <stop offset="100%" stop-color="${c.tip}" />
          </radialGradient>
          <radialGradient id="xmasCore-${c.key}" cx="50%" cy="45%" r="55%">
            <stop offset="0%" stop-color="${c.core}" stop-opacity="0.82" />
            <stop offset="100%" stop-color="${c.top}" stop-opacity="0" />
          </radialGradient>
          <radialGradient id="xmasGlow-${c.key}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="${c.glow}" stop-opacity="0.30" />
            <stop offset="50%" stop-color="${c.glow}" stop-opacity="0.09" />
            <stop offset="100%" stop-color="${c.glow}" stop-opacity="0" />
          </radialGradient>
        `).join('')}
      </defs>
    </svg>`;

  const swagCount = 7; // 7 * 320px = 2240px -> airy, edge-to-edge up to 1920px+ with zero stretch
  const delays = [0, -1.9, -0.9, -2.8, -1.4, -3.4, -0.5, -2.3];
  const durs = [4.2, 4.8, 3.9, 5.1, 4.5, 4.7];

  let bulbSeq = 0;
  const swagsHtml = Array.from({ length: swagCount }, (_, swagIdx) => {
    const lampsHtml = SWAG_LAMP_SLOTS.map((slot, slotIdx) => {
      const color = TRADITIONAL_BULBS[bulbSeq % TRADITIONAL_BULBS.length];
      const delay = delays[(bulbSeq + swagIdx) % delays.length];
      const dur = durs[(bulbSeq + slotIdx) % durs.length];
      bulbSeq += 1;
      return `
        <g class="xmas-lamp" transform="translate(${slot.x}, ${slot.y}) rotate(${slot.tilt})" style="--twinkle-dur:${dur}s;--twinkle-delay:${delay}s">
          <circle class="xmas-lamp-glow" cx="0" cy="10.8" r="12.5" fill="url(#xmasGlow-${color.key})" />
          <rect x="-1.9" y="-1.7" width="3.8" height="2.4" rx="0.9" fill="#0f2518" />
          <path d="M-2.2,0.3 L2.2,0.3 L2.6,4.4 L-2.6,4.4 Z" fill="#183d28" stroke="#0b1f14" stroke-width="0.45" />
          <rect x="-2.9" y="3.7" width="5.8" height="1.35" rx="0.65" fill="#235236" />
          <g class="xmas-lamp-lit">
            <path d="M-2.4,4.7 C-4.1,7.0 -4.4,10.9 -2.5,14.2 C-1.4,16.0 -0.55,17.1 0,17.4 C0.55,17.1 1.4,16.0 2.5,14.2 C4.4,10.9 4.1,7.0 2.4,4.7 Z" fill="url(#xmasBulb-${color.key})" />
            <ellipse cx="0" cy="10.0" rx="1.55" ry="3.1" fill="url(#xmasCore-${color.key})" />
            <path d="M-2.2,7.2 C-2.8,8.9 -2.7,11.0 -1.8,12.5" stroke="rgba(255,255,255,0.48)" stroke-width="0.85" stroke-linecap="round" fill="none" />
            <circle cx="1.25" cy="12.8" r="0.5" fill="rgba(255,255,255,0.38)" />
          </g>
        </g>`;
    }).join('');

    return `
      <svg class="xmas-swag" viewBox="0 0 320 44" fill="none" aria-hidden="true">
        <path d="M0,3 Q160,22 320,3" stroke="#132e1e" stroke-width="1.8" stroke-linecap="round" />
        <path d="M0,2.4 Q160,21.4 320,2.4" stroke="rgba(165,220,185,0.14)" stroke-width="0.65" stroke-linecap="round" />
        ${lampsHtml}
      </svg>`;
  }).join('');

  container.innerHTML = `${defsSvg}<div class="xmas-strand">${swagsHtml}</div>`;
}
