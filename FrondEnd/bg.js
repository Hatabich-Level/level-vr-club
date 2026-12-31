/* Фон сайту «Кнопки геймпада»: трикутники, кола, хрестики й квадрати пливуть угору. Малюється в #particles-js */
(() => {
  const box = document.getElementById('particles-js');
  if (!box) return;
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'display:block;width:100%;height:100%';
  box.appendChild(canvas);
  const x = canvas.getContext('2d');
  if (!x) return;

  const BLUE = '66,191,221', RED = '187,21,82', CREAM = '252,234,214';
  const COLORS = [BLUE, RED, CREAM, BLUE]; // трикутник, коло, хрестик, квадрат
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rnd = (a, b) => a + Math.random() * (b - a);
  // Взимку (грудень–лютий) поверх кнопок падає сніг; навесні зникає сам
  const winter = [11, 0, 1].includes(new Date().getMonth());
  let W = 0, H = 0, D = 1, shapes = [], snow = [], shown = 0;

  // Скільки фон може дозволити собі на цьому пристрої: 0 — повний, 1 — легкий (менше кадрів і сніжинок),
  // 2 — найлегший (ще рідше й дрібніше полотно, але рухається), 3 — нерухомий, лише коли не тягне зовсім.
  // Повільний ПК сам опускається на рівень нижче; пам'ятаємо це тиждень, далі пробуємо знову
  const KEY = 'levelBg2', WEEK = 7 * 864e5, GAP = [30, 62, 95];
  let level = (navigator.hardwareConcurrency || 4) <= 2 ? 1 : 0;
  try { const [l, at] = (localStorage.getItem(KEY) || '').split(':').map(Number); if ((l === 1 || l === 2 || l === 3) && Date.now() - at < WEEK) level = l; } catch (e) { /* сховище вимкнене */ }

  function build() {
    // Ділимо екран на смуги, щоб фігури не збивалися в одному місці
    const n = W < 700 ? 16 : 34;
    shapes = Array.from({ length: n }, (_, i) => ({
      kind: i % 4, x: ((i * 7) % n + rnd(0.1, 0.9)) * W / n, y: (i + rnd(0, 1)) * (H + 120) / n,
      speed: rnd(10, 28), size: rnd(12, 34), alpha: rnd(0.25, 0.65), phase: rnd(0, 6), spin: rnd(-0.3, 0.3)
    }));
    // Близькі сніжинки більші, яскравіші й падають швидше; кожна дев'ята — з промінцями
    snow = !winter ? [] : Array.from({ length: W < 700 ? 60 : 150 }, (_, i) => {
      const near = Math.random(), star = i % 9 === 0;
      return { x: rnd(0, W), y: rnd(0, H + 40), star, size: star ? rnd(6, 11) : 1 + near * 2.4, speed: 22 + near * 40,
        alpha: star ? rnd(0.45, 0.75) : 0.3 + near * 0.55, sway: rnd(8, 26), phase: rnd(0, 6) };
    });
  }

  // Світіння нерухоме, тож лежить під полотном звичайним CSS і не перемальовується щокадру
  function glow() {
    const r = Math.max(W, H) * 0.4;
    // На iPhone фон не заходить під панель браузера, тож до нижнього краю все має згаснути, інакше видно лінію
    const phone = H > W;
    const spot = (cx, cy, color, a) => `radial-gradient(circle ${r}px at ${cx}px ${cy}px,rgba(${color},${a}),rgba(${color},0))`;
    box.style.backgroundImage = spot(W * 0.95, phone ? H * 0.3 : H * 0.5, RED, 0.18) + ',' + spot(W * 0.1, phone ? H * 0.58 : H, BLUE, 0.16);
  }

  function draw(time) {
    shown = time;
    x.setTransform(D, 0, 0, D, 0, 0);
    x.clearRect(0, 0, W, H);
    const span = H + 120;
    x.lineWidth = 2.5;
    x.lineJoin = 'round';
    for (const p of shapes) {
      const s = p.size, y = ((p.y - p.speed * time) % span + span) % span - 60;
      const fade = Math.max(0, Math.min(1, (H - y - s) / 110));
      if (!fade) continue;
      x.save();
      x.translate(p.x + 14 * Math.sin(time * 0.4 + p.phase), y);
      x.rotate(0.35 * Math.sin(time * p.spin + p.phase));
      x.strokeStyle = `rgba(${COLORS[p.kind]},${p.alpha * fade})`;
      x.beginPath();
      if (p.kind === 0) { x.moveTo(0, -s * 0.7); x.lineTo(s * 0.75, s * 0.6); x.lineTo(-s * 0.75, s * 0.6); x.closePath(); }
      else if (p.kind === 1) x.arc(0, 0, s * 0.65, 0, 7);
      else if (p.kind === 2) { x.moveTo(-s * 0.55, -s * 0.55); x.lineTo(s * 0.55, s * 0.55); x.moveTo(s * 0.55, -s * 0.55); x.lineTo(-s * 0.55, s * 0.55); }
      else x.rect(-s * 0.6, -s * 0.6, s * 1.2, s * 1.2);
      x.stroke();
      x.restore();
    }
    drawSnow(time);
  }

  function drawSnow(time) {
    const span = H + 40;
    x.lineWidth = 1.3;
    x.lineCap = 'round';
    for (let i = 0; i < snow.length; i += [1, 2, 3, 3][level]) {
      const p = snow[i], y = (p.y + p.speed * time) % span - 20;
      const fade = Math.max(0, Math.min(1, (H - y - p.size) / 90));
      if (!fade) continue;
      const cx = p.x + p.sway * Math.sin(time * 0.5 + p.phase), color = `rgba(235,247,255,${p.alpha * fade})`;
      x.beginPath();
      if (!p.star) { x.fillStyle = color; x.arc(cx, y, p.size, 0, 7); x.fill(); continue; }
      x.strokeStyle = color;
      for (let k = 0; k < 6; k++) {
        const a = k * Math.PI / 3 + time * 0.3 + p.phase, c = Math.cos(a), n = Math.sin(a), s = p.size;
        x.moveTo(cx, y);
        x.lineTo(cx + c * s, y + n * s);
        for (const side of [-0.7, 0.7]) {
          x.moveTo(cx + c * s * 0.55, y + n * s * 0.55);
          x.lineTo(cx + c * s * 0.55 + Math.cos(a + side) * s * 0.35, y + n * s * 0.55 + Math.sin(a + side) * s * 0.35);
        }
      }
      x.stroke();
    }
  }

  function resize() {
    const w = box.clientWidth, h = box.clientHeight;
    // Рядок адреси на телефоні ховається під час гортання: через це фон не перебудовуємо
    if (!w || !h || (w === W && Math.abs(h - H) < 120)) return;
    W = w; H = h;
    glow();
    build();
    size();
  }
  function size() {
    D = level ? [0, 0.75, 0.5, 0.5][level] : Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = W * D;
    canvas.height = H * D;
    draw(shown);
  }
  resize();
  window.addEventListener('resize', resize);
  if (still) return;

  let last = 0, prev = 0, sum = 0, n = 0, late = 0, slow = 0, from = 0;
  // Кожен десятий кадр довший за 45 мс — око бачить ривки (рівні 30 кадрів на секунду в економному режимі — це нормально). Дві повільні півтори секунди поспіль — спрощуємо фон
  function watch(now) {
    const d = now - prev;
    prev = now;
    if (d > 1000 || document.readyState !== 'complete') { sum = n = late = slow = 0; from = now + 1500; return; } // вкладка спала або сторінка ще вантажиться
    if (now < from) return;
    sum += d; n++; if (d > 45) late++;
    if (sum < 1500) return;
    // Найлегший фон зупиняємо лише тоді, коли сторінка дає менше 12 кадрів на секунду
    slow = (level < 2 ? late / n > 0.1 : sum / n > 85) ? slow + 1 : 0;
    sum = n = late = 0;
    if (slow < 2) return;
    slow = 0; from = now + 1000; level++;
    try { localStorage.setItem(KEY, level + ':' + Date.now()); } catch (e) { /* сховище вимкнене */ }
    size();
  }
  requestAnimationFrame(function loop(now) {
    if (level > 2) return; // лишається останній малюнок
    requestAnimationFrame(loop);
    // ~30 кадрів на секунду, щоб не їсти батарею; під відкритим вікном фон прихований
    if (box.style.display === 'none') { prev = 0; return; }
    watch(now);
    if (now - last < GAP[level]) return;
    last = now;
    draw(now / 1000);
  });
})();

// Новорічна шапочка на логотипі та іконці вкладки: лише перед Новим роком, 1–31 грудня. Щороку вмикається і зникає сама
(() => {
  if (new Date().getMonth() !== 11) return;
  const HAT = `<g transform="translate(35 11) rotate(-14)" stroke="#0a0a0a" stroke-width="2" stroke-linejoin="round"><path d="M-20 0C-18-14-6-24 9-24C25-24 36-13 39 3C33-4 27-7 20-7C20-4 20-2 19 0Z" style="fill:#D61C61"/><path d="M20-7C15-8 11-12 9-17C16-15 27-13 39 3C33-4 27-7 20-7Z" style="fill:#8E0F3E" stroke="none"/><circle cx="40" cy="6" r="6.5" fill="#FCEAD6"/><rect x="-25" y="-5" width="48" height="11" rx="5.5" fill="#FCEAD6"/></g>`;
  const put = () => {
    document.querySelectorAll('.logo svg, .hd a svg').forEach((s) => {
      if (s.querySelector('.ny-hat')) return;
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', 'ny-hat'); g.innerHTML = HAT;
      s.style.overflow = 'visible'; s.appendChild(g);
    });
    // Пошуковикам — завжди звичайна: Google просить, щоб адреса іконки не мінялась
    const i = document.querySelector('link[rel="icon"]'); if (i && !/bot|google/i.test(navigator.userAgent)) i.href = '/icons/ny/favicon-96.png';
    // Іконка застосунку на головному екрані телефона (iPhone бере першу, Android — з маніфесту)
    const a = document.querySelector('link[rel="apple-touch-icon"]'); if (a) a.href = '/icons/ny/apple-touch-icon.png?v=2';
    const m = document.querySelector('link[rel="manifest"]'); if (m) m.href = '/manifest-ny.webmanifest';
  };
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', put) : put();
})();
