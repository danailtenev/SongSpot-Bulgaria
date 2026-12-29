// Lightweight confetti burst on Win matching Songspot's stage celebration
let activeFrameId = null;

export function fireConfetti(canvas, accentHex = '#19df70', { festive = false } = {}) {
  if (!canvas) return;
  if (activeFrameId) {
    cancelAnimationFrame(activeFrameId);
    activeFrameId = null;
  }
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  ctx.scale(dpr, dpr);

  const colors = festive
    ? ['#ef4444', '#ffd166', '#19df70', '#ffffff', '#bae6fd', accentHex]
    : [accentHex, '#ffffff', '#00966e', '#d62612', '#ffca12', '#39e887'];
  const particles = [];
  const originX = window.innerWidth / 2;
  const originY = Math.min(window.innerHeight * 0.44, 380);

  for (let i = 0; i < 85; i++) {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.25;
    const speed = 5 + Math.random() * 10;
    particles.push({
      x: originX + (Math.random() - 0.5) * 40,
      y: originY + (Math.random() - 0.5) * 20,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 2.5,
      size: 5 + Math.random() * 5,
      color: colors[Math.floor(Math.random() * colors.length)],
      rot: Math.random() * Math.PI * 2,
      vRot: (Math.random() - 0.5) * 0.25,
      alpha: 1,
      decay: 0.011 + Math.random() * 0.009
    });
  }

  function render() {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    let alive = 0;

    for (const p of particles) {
      if (p.alpha <= 0) continue;
      alive++;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.28; // gravity
      p.vx *= 0.985;
      p.rot += p.vRot;
      p.alpha -= p.decay;

      ctx.save();
      ctx.globalAlpha = Math.max(0, p.alpha);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.65);
      ctx.restore();
    }

    if (alive > 0) {
      activeFrameId = requestAnimationFrame(render);
    } else {
      activeFrameId = null;
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    }
  }

  render();
}
