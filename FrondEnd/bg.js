/* Фон сайту «Мікросхема»: доріжки, якими біжать вогники. Малюється в #particles-js */
(() => {
  const box = document.getElementById('particles-js');
  if (!box) return;
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'display:block;width:100%;height:100%';
  box.appendChild(canvas);
  const x = canvas.getContext('2d');
  if (!x) return;

  const BLUE = '66,191,221', RED = '187,21,82';
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rnd = (a, b) => a + Math.random() * (b - a);
  let W = 0, H = 0, D = 1, tracks = [];

  function build() {
    const n = W < 700 ? 12 : 26;
    tracks = Array.from({ length: n }, (_, i) => {
      // Доріжка: пряма, скіс, пряма. Кожна друга йде справа наліво
      const y = (i + 0.5) * H / n, a = rnd(0.05, 0.45) * W;
      const k = (Math.random() < 0.5 ? -1 : 1) * rnd(25, 80), b = a + Math.abs(k);
      const p = [[-10, y], [a, y], [b, y + k], [rnd(b + W * 0.15, W * 1.1), y + k]];
      if (i % 2) p.forEach((q) => { q[0] = W - q[0]; });
      const at = [0];
      for (let j = 1; j < 4; j++) at.push(at[j - 1] + Math.hypot(p[j][0] - p[j - 1][0], p[j][1] - p[j - 1][1]));
      return { p, at, len: at[3], color: i % 4 === 1 ? RED : BLUE, shift: rnd(0, 9), speed: rnd(90, 190) };
    });
  }

  function point(t, d) {
    d = Math.max(0, Math.min(t.len, d));
    let j = 1;
    while (j < 3 && t.at[j] < d) j++;
    const f = (d - t.at[j - 1]) / (t.at[j] - t.at[j - 1]), a = t.p[j - 1], b = t.p[j];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }

  function draw(time) {
    x.setTransform(D, 0, 0, D, 0, 0);
    x.clearRect(0, 0, W, H);
    for (const t of tracks) {
      x.lineWidth = 1.2;
      x.strokeStyle = `rgba(${t.color},.28)`;
      x.beginPath();
      t.p.forEach((q, i) => (i ? x.lineTo(q[0], q[1]) : x.moveTo(q[0], q[1])));
      x.stroke();
      x.beginPath();
      x.arc(t.p[3][0], t.p[3][1], 4, 0, 7);
      x.stroke();
      if (still) continue;

      const head = ((time + t.shift) * t.speed) % (t.len + 500);
      x.lineWidth = 2.4;
      for (let k = 0; k < 10; k++) {
        const from = head - k * 12, to = from - 12;
        if (from <= 0 || to > t.len) continue;
        x.strokeStyle = `rgba(${t.color},${0.95 * (1 - k / 10)})`;
        x.beginPath();
        x.moveTo(...point(t, from));
        for (const s of t.at) if (s < from && s > to) x.lineTo(...point(t, s));
        x.lineTo(...point(t, to));
        x.stroke();
      }
      if (head < t.len) {
        const [cx, cy] = point(t, head), g = x.createRadialGradient(cx, cy, 0, cx, cy, 16);
        g.addColorStop(0, `rgba(${t.color},.7)`);
        g.addColorStop(1, `rgba(${t.color},0)`);
        x.fillStyle = g;
        x.fillRect(cx - 16, cy - 16, 32, 32);
      }
    }
  }

  function resize() {
    const w = box.clientWidth, h = box.clientHeight;
    // Рядок адреси на телефоні ховається під час гортання: через це фон не перебудовуємо
    if (!w || !h || (w === W && Math.abs(h - H) < 120)) return;
    W = w; H = h; D = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = W * D;
    canvas.height = H * D;
    build();
    if (still) draw(0);
  }
  resize();
  window.addEventListener('resize', resize);
  if (still) return;

  let last = 0;
  requestAnimationFrame(function loop(now) {
    requestAnimationFrame(loop);
    // ~30 кадрів на секунду, щоб не їсти батарею; під відкритим вікном фон прихований
    if (now - last < 30 || box.style.display === 'none') return;
    last = now;
    draw(now / 1000);
  });
})();
