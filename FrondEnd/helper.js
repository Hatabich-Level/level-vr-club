// =============================================
// 🧭 ПОМІЧНИК БРОНЮВАННЯ
// Питає простими словами: що, скільки вас, коли. Показує лише вільні години,
// сам кладе гру в кошик і відкриває звичайне вікно бронювання.
// Користується кошиком, цінами й вікном зі script.js
// =============================================
(() => {
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const btn = (cls, text, go) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = go; return b; };
    const DAYS = ['нд', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'], TOTAL = 4;
    const PHONE = '098 589 73 88', TEL = 'tel:+380985897388';
    // max — скільки гравців можна обрати; each — кожному потрібен свій комплект
    const KINDS = {
        ps5: { name: 'PlayStation 5', about: 'Ігри на великому екрані, самому або з друзями', device: 'PlayStation 5 PRO', max: 4 },
        oculus: { name: 'Oculus 2', about: 'VR-окуляри без дротів, легко почати вперше', device: 'Oculus 2', max: 2, each: true },
        psvr2: { name: 'PS VR2', about: 'VR-окуляри від PlayStation, для одного', device: 'PS VR2', max: 1 },
        vip: { name: 'VIP кімната', about: 'Окрема кімната для компанії: PS5 і VR', device: 'VIP кімната (PS5 + VR)', max: 1 }
    };
    // «Не знаю, що обрати»: питання → готова відповідь
    const TIPS = [
        ['Хочу спробувати VR', 'oculus', 1],
        ['Прийду з другом, пограти разом', 'ps5', 2],
        ['Нас ціла компанія', 'vip', 1],
        ['Просто пограти самому', 'ps5', 1]
    ];
    let S, box, body, last, seq = 0;

    const kyivDay = (k) => new Date(Date.now() + k * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
    const plural = (n, a, b, c) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? a : n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14) ? b : c}`;
    const dayName = (d) => d === kyivDay(0) ? 'сьогодні' : d === kyivDay(1) ? 'завтра' : `${DAYS[new Date(d + 'T12:00:00').getDay()]}, ${d.slice(8)}.${d.slice(5, 7)}`;
    // Обране → те саме, що кладуть у кошик картки тарифів. Троє чи четверо на PS5 — це дві приставки
    function items() {
        if (S.own) return cart;
        const K = KINDS[S.kind], list = [];
        if (K.each) for (let i = 0; i < S.people; i++) list.push(1);
        else for (let left = S.people; left > 0; left -= 2) list.push(Math.min(2, left));
        return cartFromItems(list.map((persons) => ({ device: K.device, duration: S.hours, persons })));
    }
    // «PlayStation 5 PRO × 2, 2 год»: однакове в кошику пишемо один раз
    const what = () => { const M = new Map(); cart.forEach((i) => { const k = i.device + '|' + i.duration; M.set(k, (M.get(k) || 0) + 1); }); return [...M].map(([k, n]) => { const [d, h] = k.split('|'); return `${d}${n > 1 ? `\u00a0×\u00a0${n}` : ''}, ${h} год`; }).join('; '); };
    const sum = () => items().reduce((a, i) => a + i.price, 0);

    function build() {
        box = el('div', 'helper');
        box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-labelledby', 'helper-title');
        const card = el('div', 'helper-card'), x = btn('helper-x', '×', closeHelper);
        x.setAttribute('aria-label', 'Закрити помічника');
        body = el('div', 'helper-body');
        const call = el('p', 'helper-call', 'Не виходить? Зателефонуйте: '), a = el('a', '', PHONE);
        a.href = TEL; call.appendChild(a);
        if (window.openChat) call.append(' або ', btn('helper-chat', 'напишіть у чат', () => { closeHelper(); openChat(); }));
        card.append(x, body, call);
        box.appendChild(card);
        box.addEventListener('click', (e) => { if (e.target === box) closeHelper(); });
        document.addEventListener('keydown', (e) => {
            if (!box.classList.contains('open')) return;
            if (e.key === 'Escape') return closeHelper();
            if (e.key !== 'Tab') return;
            const F = [...box.querySelectorAll('button:not(:disabled),a[href],input')].filter((n) => n.offsetParent), end = e.shiftKey ? F[0] : F[F.length - 1];
            if (document.activeElement === end || !box.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? F[F.length - 1] : F[0]).focus(); }
        });
        document.body.appendChild(box);
    }
    function step(n, title, hint, back) {
        seq++;
        body.textContent = '';
        const bar = el('div', 'helper-steps');
        for (let i = 1; i <= TOTAL; i++) bar.appendChild(el('i', i <= n ? 'on' : ''));
        const top = el('div', 'helper-top');
        if (back) top.appendChild(btn('helper-back', '‹ Назад', back));
        top.appendChild(el('span', '', `Крок ${n} з ${TOTAL}`));
        const h = el('h2', '', title); h.id = 'helper-title'; h.tabIndex = -1;
        body.append(top, bar, h);
        if (hint) body.appendChild(el('p', 'helper-hint', hint));
        body.scrollTop = 0;
        h.focus({ preventScroll: true });
    }

    function askWhat() {
        S.own = false;
        step(1, 'На чому хочете грати?');
        const free = cart.length && !cart.some((i) => /^День народження/i.test(i.device));
        if (free) body.appendChild(btn('helper-own', `У кошику вже є: ${what()}. Обрати для цього час ›`, () => { S.own = true; askWhen(); }));
        const P = { ps5: CLUB_PRICES.ps5.one, vip: CLUB_PRICES.vip, psvr2: CLUB_PRICES.psvr2, oculus: CLUB_PRICES.oculus }, list = el('div', 'helper-kinds');
        for (const k in KINDS) {
            const b = btn('helper-kind', undefined, () => pick(k, 1));
            b.append(el('b', '', KINDS[k].name), el('span', '', KINDS[k].about), el('em', '', `${k === 'ps5' ? 'від ' : ''}${P[k]} грн/год`));
            list.appendChild(b);
        }
        body.append(list, btn('helper-alt', 'Не знаю, порадьте', advise));
    }
    function advise() {
        step(1, 'Що вам ближче?', 'Натисніть, а я підберу.', askWhat);
        const list = el('div', 'helper-list');
        TIPS.forEach(([t, k, n]) => { const b = btn('', undefined, () => pick(k, n)); b.append(el('b', '', t), el('span', '', KINDS[k].name)); list.appendChild(b); });
        const bd = el('a', ''); bd.href = 'birthday.html'; bd.append(el('b', '', 'Святкуємо день народження'), el('span', '', 'Окрема сторінка')); list.appendChild(bd);
        body.appendChild(list);
    }
    function pick(k, n) { S.kind = k; S.people = n; askHow(); }

    function choice(label, values, cur, text, set) {
        const g = el('div', 'helper-pick'); g.setAttribute('role', 'group'); g.setAttribute('aria-label', label);
        g.appendChild(el('span', '', label));
        const row = el('div');
        values.forEach((v) => {
            const b = btn('', text(v), () => { set(v); [...row.children].forEach((x) => x.setAttribute('aria-pressed', x === b)); });
            b.setAttribute('aria-pressed', v === cur); row.appendChild(b);
        });
        g.appendChild(row); body.appendChild(g);
    }
    function askHow() {
        const K = KINDS[S.kind];
        step(2, K.max > 1 ? 'Скільки вас і на скільки годин?' : 'На скільки годин?', S.kind === 'vip' ? 'Ціна за всю кімнату, а не з людини.' : '', askWhat);
        const total = el('p', 'helper-sum'), draw = () => {
            const n = items().length;
            total.textContent = `Разом ${sum()} грн`;
            if (n > 1) total.appendChild(el('span', '', K.each ? `${plural(n, 'окуляри', 'окуляри', 'окулярів')}, кожному свої` : `${plural(n, 'приставка', 'приставки', 'приставок')}${S.people % 2 ? ': за однією двоє, за другою один' : ', по двоє за кожною'}`));
        };
        if (K.max > 1) choice('Гравців', Array.from({ length: K.max }, (_, i) => i + 1), S.people, String, (v) => { S.people = v; draw(); });
        choice('Годин', [1, 2, 3, 4], S.hours, String, (v) => { S.hours = v; draw(); });
        draw();
        body.append(total, btn('helper-go', 'Далі: обрати час', () => askWhen()));
    }

    function askWhen() {
        step(3, 'Коли прийдете?', 'Показую лише вільні години.', S.own ? askWhat : askHow);
        if (!S.date || S.date < kyivDay(0)) S.date = kyivDay(0);
        const days = el('div', 'helper-days'), slots = el('div', 'helper-slots');
        slots.setAttribute('aria-live', 'polite');
        const other = el('label', 'helper-date', 'Інший день '), inp = el('input');
        inp.type = 'date'; inp.min = kyivDay(0); inp.max = kyivDay(364); other.appendChild(inp);
        const mark = () => { [...days.children].forEach((b) => b.setAttribute('aria-pressed', b.dataset.d === S.date)); inp.value = S.date; };
        const go = (d) => { S.date = d; mark(); load(slots, go); };
        for (let k = 0; k < 7; k++) { const d = kyivDay(k), b = btn('', dayName(d), () => go(d)); b.dataset.d = d; days.appendChild(b); }
        inp.onchange = () => { if (inp.value >= inp.min && inp.value <= inp.max) go(inp.value); };
        body.append(days, other, slots);
        go(S.date);
    }
    async function load(at, go) {
        const mine = ++seq, date = S.date, note = (t) => { at.textContent = ''; at.appendChild(el('p', 'helper-hint', t)); };
        note('Дивлюся, що вільно…');
        const slow = setTimeout(() => { if (mine === seq) note('Ще хвилинку, сервер прокидається…'); }, 5000);
        let j;
        try {
            j = await (await fetch(`${BOOKING_API}/api/slots`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date, cart: items().map((i) => ({ device: i.device, duration: i.duration, persons: i.persons })) }) })).json();
        } catch (e) { j = null; }
        clearTimeout(slow);
        if (mine !== seq) return; // уже обрали інший день або крок
        if (!j || !j.success) {
            note(`${(j && j.message) || 'Немає зв\'язку.'} Спробуйте ще раз або зателефонуйте.`);
            at.appendChild(btn('helper-alt', 'Спробувати ще раз', () => load(at, go)));
            return;
        }
        const ok = j.slots.filter((s) => s.ok);
        if (!ok.length) {
            note(j.closed ? `${j.closed} Оберіть інший день.` : j.slots.every((s) => s.past) ? 'Сьогодні вже пізно, клуб зачиняється.' : `${j.note ? j.note + ' ' : ''}На ${dayName(date)} вільного часу для цього немає.`);
            const next = j.next || new Date(new Date(date + 'T12:00:00Z').getTime() + 864e5).toISOString().slice(0, 10);
            at.appendChild(btn('helper-alt', `Подивитися ${dayName(next)}`, () => go(next)));
            return;
        }
        at.textContent = '';
        if (j.note) at.appendChild(el('p', 'helper-hint', j.note));
        [['Вдень', 0, 17], ['Увечері', 17, 24]].forEach(([t, a, b]) => {
            const L = ok.filter((s) => +s.time.slice(0, 2) >= a && +s.time.slice(0, 2) < b);
            if (!L.length) return;
            const row = el('div');
            L.forEach((s) => row.appendChild(btn('', s.time, () => finish(s.time))));
            at.append(el('span', '', t), row);
        });
    }

    function finish(time) {
        if (!S.own) { cart = items(); totalPrice = sum(); renderCart(); }
        const d = document.getElementById('date'), t = document.getElementById('time');
        d.value = S.date; t.value = time;
        closeHelper(true);
        openModal();
        const form = document.getElementById('dateTimeForm');
        let tip = document.getElementById('helper-tip');
        if (!tip) { tip = el('p'); tip.id = 'helper-tip'; form.prepend(tip); }
        tip.textContent = '';
        tip.append(el('b', '', `Крок 4 з ${TOTAL}. `), `${what()} · ${dayName(S.date)} о ${time}. Впишіть ім'я й телефон і натисніть «Підтвердити».`);
        form.scrollTop = 0;
        const name = document.getElementById('name');
        if (!name.value) name.focus({ preventScroll: true });
    }

    window.openHelper = () => {
        if (!box) build();
        last = document.activeElement;
        S = { kind: 'ps5', people: 1, hours: 1, date: '', own: false };
        const side = document.getElementById('cart-sidebar');
        if (side && side.classList.contains('open')) toggleCart();
        box.classList.add('open');
        document.body.style.overflow = 'hidden';
        askWhat();
    };
    function closeHelper(keep) {
        seq++;
        box.classList.remove('open');
        document.body.style.overflow = '';
        if (keep !== true && last && last.focus) last.focus({ preventScroll: true });
    }
    // Підказка кроку 4 потрібна лише після помічника
    const close0 = window.closeModal;
    window.closeModal = () => { const t = document.getElementById('helper-tip'); if (t) t.remove(); close0(); };

    // Посилання з кошика, застосунку й інших сторінок: index.html?help=1
    window.addEventListener('load', () => {
        const url = new URL(location.href);
        if (!url.searchParams.has('help')) return;
        url.searchParams.delete('help');
        history.replaceState(null, '', url);
        window.openHelper();
    });
})();
