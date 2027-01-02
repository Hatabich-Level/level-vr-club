// =============================================
// 📷 СКАНЕР ШТРИХКОДІВ У ТЕЛЕФОНІ (лише для адмінів)
// openScan(send): камера читає код, send({code,key}) передає його в програму на комп'ютері.
// Зображення з камери нікуди не надсилається — іде лише номер коду.
// Читання коду: zxing-wasm (MIT) у /scan, вантажиться аж після натискання кнопки.
// =============================================
(() => {
    const FORMATS = ['EAN13', 'EAN8', 'UPCA', 'UPCE'];
    let lib = null, S = null;
    const loadLib = () => lib || (lib = new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = '/scan/zxing.js'; s.onload = ok; s.onerror = () => no(new Error('lib')); document.head.appendChild(s);
    }).then(() => window.ZXingWASM.prepareZXingModule({ overrides: { locateFile: (p) => '/scan/' + p }, fireImmediately: true }))
        .catch((e) => { lib = null; throw e; }));

    const CSS = `#lvScan{position:fixed;inset:0;z-index:100000;background:#050505;color:#fff;font:16px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;display:flex;flex-direction:column;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom);text-align:left}
#lvScan *{box-sizing:border-box}
#lvScan button{font:600 15px/1.2 inherit;font-family:inherit;min-height:44px;padding:10px 16px;border:1px solid #3c5862;background:#10181c;color:#fff;cursor:pointer;border-radius:0}
#lvScan .top{display:flex;align-items:center;gap:10px;padding:10px 14px}#lvScan .top b{flex:1;font-size:18px}
#lvScan .cam{position:relative;flex:1;min-height:120px;overflow:hidden;background:#000}
#lvScan video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
#lvScan .aim{position:absolute;left:8%;right:8%;top:50%;height:min(38vw,170px);transform:translateY(-50%);border:3px solid #42BFDD;box-shadow:0 0 0 2000px rgba(0,0,0,.45);transition:border-color .15s}
#lvScan .aim.ok{border-color:#2ef08f}#lvScan .aim.bad{border-color:#ff5c8a}
#lvScan .hint{position:absolute;left:0;right:0;bottom:10px;text-align:center;font-size:14px;padding:0 16px;text-shadow:0 1px 4px #000}
#lvScan .res{margin:10px 14px 0;padding:12px 14px;min-height:74px;border-left:4px solid #42BFDD;background:#10181c}
#lvScan .res.ok{border-color:#2ef08f}#lvScan .res.bad{border-color:#ff5c8a}#lvScan .res.new{border-color:#FFC857}
#lvScan .res b{display:block;font-size:18px;overflow-wrap:anywhere}#lvScan .res span{color:#A9B4BC;font-size:14px}
#lvScan form{display:flex;gap:8px;padding:10px 14px 14px}
#lvScan input{flex:1;min-width:0;height:44px;font-size:16px;font-family:inherit;padding:0 12px;background:#10181c;border:1px solid #26363d;color:#fff;border-radius:0;outline-offset:-1px}`;

    let ac = null;
    const beep = (f, n) => { try {
        if (!ac) return; const o = ac.createOscillator(), g = ac.createGain(); g.gain.value = .15; o.frequency.value = f; o.connect(g); g.connect(ac.destination);
        o.start(); o.stop(ac.currentTime + n);
    } catch (e) { /* без звуку */ } };
    const key = () => Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');

    function show(cls, title, sub) {
        if (!S) return; S.res.className = 'res ' + cls; S.res.textContent = '';
        const b = document.createElement('b'), s = document.createElement('span'); b.textContent = title; s.textContent = sub || ''; S.res.append(b, s);
        S.aim.className = 'aim ' + (cls === 'new' ? 'ok' : cls);
    }
    async function push(code) {
        const me = S; if (!me || me.busy) return; me.busy = true;
        beep(1760, .07); if (navigator.vibrate) navigator.vibrate(60); show('', code, 'Передаю в програму…');
        let j = null; try { j = await me.send({ code, key: key() }); } catch (e) { /* немає зв'язку */ }
        if (S !== me) return;
        if (j && j.success && j.result) { show(j.result.kind, j.result.title, j.result.text); if (j.result.kind === 'bad') beep(300, .25); }
        else { show('bad', (j && j.message) || 'Немає зв\'язку з сайтом', code); beep(300, .25); }
        me.busy = false; me.until = Date.now() + 700;
    }
    // Той самий код рахуємо вдруге, лише коли його прибрали з кадру й показали знову
    function seen(code) {
        const now = Date.now();
        if (!code) { if (S.last && now - S.lastAt > 900) { S.last = ''; S.aim.className = 'aim'; } return; }
        if (code === S.last) { S.lastAt = now; return; }
        if (S.busy || now < (S.until || 0)) return;
        if (S.cand !== code) { S.cand = code; return; } // два однакових читання поспіль — захист від помилки
        S.cand = ''; S.last = code; S.lastAt = now; push(code);
    }
    async function loop(me) {
        const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
        while (S === me) {
            const v = me.video, W = v.videoWidth, H = v.videoHeight;
            if (W && H && v.readyState >= 2 && !document.hidden) {
                const h = Math.round(Math.min(H, W * .7)), k = Math.min(1, 1280 / W);
                cv.width = Math.round(W * k); cv.height = Math.round(h * k);
                cx.drawImage(v, 0, Math.round((H - h) / 2), W, h, 0, 0, cv.width, cv.height);
                let code = '';
                try {
                    const r = await window.ZXingWASM.readBarcodes(cx.getImageData(0, 0, cv.width, cv.height), { formats: FORMATS, tryHarder: true, maxNumberOfSymbols: 1 });
                    const x = r.find((y) => y.isValid && /^\d{6,14}$/.test(y.text)); code = x ? x.text : '';
                } catch (e) { /* кадр не прочитався */ }
                if (S !== me) return; seen(code);
            }
            await new Promise((z) => setTimeout(z, 110));
        }
    }
    async function start(me) {
        me.hint.textContent = 'Вмикаю камеру…';
        try {
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw Object.assign(new Error('cam'), { name: 'NoApi' });
            const st = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
            if (S !== me) { st.getTracks().forEach((t) => t.stop()); return; }
            me.stream = st; me.video.srcObject = st; await me.video.play().catch(() => {});
            const tr = st.getVideoTracks()[0], cap = tr.getCapabilities ? tr.getCapabilities() : {};
            if (cap.torch) { me.torch.hidden = false; me.torch.onclick = () => { me.lit = !me.lit; tr.applyConstraints({ advanced: [{ torch: me.lit }] }).catch(() => {}); me.torch.setAttribute('aria-pressed', me.lit); me.torch.textContent = me.lit ? 'Вимкнути світло' : 'Світло'; }; }
            tr.onended = () => { if (S === me) { me.hint.textContent = ''; show('bad', 'Камера зупинилась', 'Закрийте сканер і відкрийте знову'); } };
        } catch (e) {
            if (S !== me) return; me.hint.textContent = '';
            show('bad', e.name === 'NotAllowedError' ? 'Немає дозволу на камеру' : e.name === 'NotFoundError' ? 'Камеру не знайдено' : 'Камера не відкрилась',
                e.name === 'NotAllowedError' ? 'Дозвольте камеру для цього сайту в параметрах телефона. А поки можна вписати цифри коду внизу.' : 'Закрийте інші програми з камерою або впишіть цифри коду внизу.');
            return;
        }
        try { await loadLib(); } catch (e) { if (S === me) { me.hint.textContent = ''; show('bad', 'Сканер не завантажився', 'Перевірте інтернет і відкрийте ще раз'); } return; }
        if (S !== me) return; me.hint.textContent = 'Тримайте телефон за 15–20 см, щоб код був чітким'; loop(me);
    }
    function close() {
        const me = S; if (!me) return; S = null; if (me.stream) me.stream.getTracks().forEach((t) => t.stop());
        me.box.remove(); document.documentElement.style.overflow = me.of; removeEventListener('keydown', me.esc); if (me.back && me.back.focus) me.back.focus({ preventScroll: true });
    }
    window.openScan = (send) => {
        if (S) return;
        try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume(); } catch (e) { ac = null; }
        const box = document.createElement('div'); box.id = 'lvScan'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', 'Сканер штрихкодів');
        box.innerHTML = `<style>${CSS}</style><div class="top"><b>Сканер</b><button type="button" data-t hidden>Світло</button><button type="button" data-x>Закрити</button></div>
            <div class="cam"><video playsinline muted autoplay></video><div class="aim"></div><div class="hint"></div></div>
            <div class="res" role="status" aria-live="polite"><b>Наведіть на штрихкод</b><span>На комп'ютері має бути відкрито «Зал», «Бар» або «Прихід товару»</span></div>
            <form><input inputmode="numeric" autocomplete="off" maxlength="14" placeholder="або впишіть цифри коду" aria-label="Цифри штрихкоду"><button>Додати</button></form>`;
        const q = (s) => box.querySelector(s);
        S = { box, send, video: q('video'), aim: q('.aim'), hint: q('.hint'), res: q('.res'), torch: q('[data-t]'), last: '', cand: '', of: document.documentElement.style.overflow, back: document.activeElement, esc: (e) => { if (e.key === 'Escape') close(); } };
        q('[data-x]').onclick = close; addEventListener('keydown', S.esc);
        q('form').onsubmit = (e) => { e.preventDefault(); const i = q('input'), c = i.value.replace(/\D/g, ''); if (c.length < 6) { show('bad', 'Замало цифр', 'Впишіть усі цифри під штрихкодом'); return; } if (S.busy) return; i.value = ''; i.blur(); push(c); };
        document.documentElement.style.overflow = 'hidden'; document.body.appendChild(box); q('[data-x]').focus({ preventScroll: true }); start(S);
    };
})();
