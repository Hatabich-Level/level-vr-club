// =============================================
// 💰 ПОЧАТКОВІ ЦІНИ. Чинні ціни власник міняє в адмін-панелі
// (вкладка «Ціни»), сайт бере їх із сервера: /api/prices.
// Ці ціни автоматично використовуються на головній
// сторінці (картки тарифів) і в калькуляторі бронювання
// дня народження, щоб не було розсинхрону.
// =============================================
const CLUB_PRICES = {
    ps5: { one: 150, two: 200 }, // PlayStation 5 PRO, грн/год (1 / 2 гравці)
    vip: 300,                    // VIP кімната (PS5 + VR), грн/год за кімнату
    psvr2: 200,                  // PS VR2, грн/год з особи
    oculus: 200,                 // Oculus 2, грн/год з особи
    vr: 200                      // Загальна ціна VR-окулярів з особи (калькулятор ДН)
};
let CLUB_PROMOS = []; // чинні акції на тихі години
let CLUB_CLOSED = []; // найближчі дні, коли клуб не працює: { from, to, text }

function applyPrices(d) {
    const p = d && d.prices;
    if (!p || !p.ps5 || ![p.ps5.one, p.ps5.two, p.vip, p.psvr2, p.oculus, p.vr].every((x) => Number(x) > 0)) return false;
    Object.assign(CLUB_PRICES, p);
    CLUB_PROMOS = Array.isArray(d.promos) ? d.promos : [];
    return true;
}
// Спершу останні відомі ціни (сервер може прокидатися хвилину), потім — чинні
try { applyPrices(JSON.parse(localStorage.getItem('levelPrices'))); } catch (e) { /* приватний режим */ }
async function loadPrices() {
    try {
        const d = await (await fetch('https://level-vr-club.onrender.com/api/prices', { cache: 'no-store' })).json();
        CLUB_CLOSED = Array.isArray(d.closed) ? d.closed : [];
        renderClosed();
        if (!d.success || !applyPrices(d)) return;
        try { localStorage.setItem('levelPrices', JSON.stringify({ prices: d.prices, promos: d.promos })); } catch (e) { /* приватний режим */ }
        document.dispatchEvent(new Event('pricesupdated'));
    } catch (e) { /* лишаються останні відомі */ }
}
document.addEventListener('DOMContentLoaded', loadPrices);
// Номер клубу схований за кнопкою «Показати номер»: відкривається після натискання і стає посиланням для дзвінка
document.addEventListener('click', (e) => {
    const b = e.target.closest('.tel-show');
    if (!b) return;
    const a = document.createElement('a');
    a.href = 'tel:+380985897388'; a.textContent = '098 589 73 88';
    a.className = b.className.replace('tel-show', 'tel-num'); a.style.cssText = b.style.cssText;
    b.replaceWith(a); a.focus({ preventScroll: true });
});
// Смужка «не працюємо» під шапкою
function renderClosed() {
    let box = document.getElementById('closed-bar');
    if (!CLUB_CLOSED.length) { if (box) box.remove(); closedBarSize(); updateWorkStatus(); return; }
    const head = document.querySelector('body > header');
    if (!head) return;
    if (!box) { box = document.createElement('div'); box.id = 'closed-bar'; box.setAttribute('role', 'status'); if (head.classList.contains('home-hero')) head.appendChild(box); else head.after(box); }
    box.textContent = '';
    // Два найближчі записи; «Вибачте» — лише раз
    CLUB_CLOSED.slice(0, 2).forEach((c, i) => { const p = document.createElement('p'); p.textContent = i ? c.text.replace(/^Вибачте, (.)/, (_, x) => x.toUpperCase()) : c.text; box.appendChild(p); });
    closedBarSize();
    updateWorkStatus();
}
// Головна: напис піднімається рівно на висоту смуги, щоб вона його не закривала
function closedBarSize() {
    const head = document.querySelector('.home-hero'), box = document.getElementById('closed-bar');
    if (head) head.style.setProperty('--bar', (box ? box.offsetHeight : 0) + 'px');
}
window.addEventListener('resize', closedBarSize);


// =============================================
// 🛡️ ЗАХИСТ ФОРМ БРОНЮВАННЯ ВІД СПАМУ
// =============================================
const BOOKING_API = 'https://level-vr-club.onrender.com';
let formToken = null;
let formTokenAt = 0;

// Токен форми: сервер видає його при відкритті сторінки, а приймає лише через 3+ секунди.
async function prefetchFormToken() {
    formToken = null;
    try {
        const res = await fetch(`${BOOKING_API}/api/form-token`, { cache: 'no-store' });
        const data = await res.json();
        formToken = data.token || null;
        formTokenAt = Date.now();
    } catch (e) {
        formToken = null;
    }
}

// Бере токен для відправки (одноразовий). Якщо сторінку щойно відкрили,
// трохи чекає, щоб пройти перевірку "не надто швидко".
async function takeFormToken() {
    if (!formToken) await prefetchFormToken();
    const wait = 3300 - (Date.now() - formTokenAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const t = formToken;
    formToken = null;
    return t;
}

document.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('dateTimeModal') || document.getElementById('bd-submit')) {
        prefetchFormToken(); // заодно "будить" сервер на Render
    }
});

// =============================================
// 👤 АКАУНТ КЛІЄНТА (вхід через Telegram або Google на сторінці account.html)
// =============================================
// Пункт меню: гостю «Реєстрація/Вхід», клієнту, який увійшов, «Кабінет»
function updateAccountLink() {
    const link = document.getElementById('account-link');
    if (!link) return;
    let token = '';
    try { token = (typeof LevelAuth !== 'undefined' && LevelAuth.getToken()) || localStorage.getItem('levelAuthToken') || ''; } catch (e) { /* приватний режим */ }
    link.textContent = token ? 'Кабінет' : 'Реєстрація/Вхід';
}

// Пункт меню «Турніри» видно лише тоді, коли є що показати
document.addEventListener('DOMContentLoaded', () => {
    const links = document.querySelectorAll('.events-link');
    if (!links.length) return;
    fetch(`${BOOKING_API}/api/events`).then((r) => r.json()).then((j) => {
        if (j && j.success && j.events.length) links.forEach((a) => { a.style.display = ''; });
    }).catch(() => {});
});

const LevelAuth = (() => {
    const KEY = 'levelAuthToken';
    let mem = '';
    let mePromise = null;

    const getToken = () => { try { return localStorage.getItem(KEY) || mem; } catch (e) { return mem; } };
    const setToken = (token) => {
        mem = token || '';
        mePromise = null;
        try { token ? localStorage.setItem(KEY, token) : localStorage.removeItem(KEY); } catch (e) { /* приватний режим */ }
        updateAccountLink();
    };
    const headers = () => { const t = getToken(); return t ? { Authorization: `Bearer ${t}` } : {}; };

    // Профіль поточного клієнта або null, якщо це гість
    const me = () => {
        if (!getToken()) return Promise.resolve(null);
        if (!mePromise) {
            mePromise = fetch(`${BOOKING_API}/api/me`, { headers: headers(), cache: 'no-store' })
                .then(async (res) => {
                    if (res.status === 401) { setToken(''); return null; } // сесія закінчилась
                    const data = await res.json();
                    return data && data.success ? data.user : null;
                })
                .catch(() => null);
        }
        return mePromise;
    };

    return { getToken, setToken, headers, me };
})();

// Посилання друга (?ref=КОД): запамʼятовуємо, а привʼяжемо після входу в кабінет
(function rememberReferral() {
    try {
        const code = new URLSearchParams(location.search).get('ref');
        if (!code || !/^[A-Za-z0-9]{4,12}$/.test(code)) return;
        localStorage.setItem('levelRef', JSON.stringify({ code: code.toUpperCase(), at: Date.now() }));
        window.__levelRefNew = true;
    } catch (e) { /* приватний режим */ }
})();
document.addEventListener('DOMContentLoaded', () => {
    if (!window.__levelRefNew || LevelAuth.getToken() || typeof showNotification !== 'function') return;
    showNotification('🎁 Тебе запросив друг! Увійди в кабінет через Telegram або Google — після першої гри отримаєш бонусні бали.', 'success');
});

updateAccountLink(); // одразу, щоб напис не блимав; якщо сесія вже недійсна, me() нижче поверне «Реєстрація/Вхід»

// Клієнту, який увійшов, підставляємо імʼя й телефон у форми бронювання
async function prefillBookingForms() {
    const user = await LevelAuth.me();
    if (!user) return;
    for (const [id, value] of [['name', user.name], ['phone', user.phone], ['bd-name', user.name], ['bd-phone', user.phone]]) {
        const el = document.getElementById(id);
        if (el && !el.value && value) el.value = value;
    }
}
document.addEventListener('DOMContentLoaded', prefillBookingForms);

// =============================================
// 🟢 ВІЛЬНІ МІСЦЯ НА ОБРАНИЙ ЧАС
// =============================================
const AVAILABILITY_LABELS = { ps5: 'PS5', oculus: 'Oculus', vr2: 'PS VR2', vip: 'VIP' };

async function fetchAvailability(date, time, items) {
    const res = await fetch(`${BOOKING_API}/api/availability`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, time, cart: items })
    });
    return res.json();
}

// Лист очікування: час зайнятий — напишемо клієнту, коли місце звільниться
function waitBox(data, items, mk) {
    const box = mk('div', 'margin-top:12px;padding-top:12px;border-top:1px dashed rgba(0,240,255,.3)');
    const token = LevelAuth.getToken();
    box.appendChild(mk('div', 'margin-bottom:8px', `Потрібен саме ${data.time}? Напишемо вам, якщо місце звільниться.`));
    const b = mk(token ? 'button' : 'a', 'display:inline-flex;align-items:center;min-height:44px;padding:0 18px;background:none;border:1px solid #FFC857;color:#FFC857;font:600 14px "Noto Sans",sans-serif;cursor:pointer;text-decoration:none',
        token ? 'Повідомити мене' : 'Увійти, щоб отримати повідомлення');
    box.appendChild(b);
    if (!token) { b.href = 'account.html'; return box; }
    b.type = 'button';
    const msg = mk('div', 'margin-top:8px;color:#FF6A9A');
    msg.setAttribute('role', 'status');
    box.appendChild(msg);
    b.addEventListener('click', async () => {
        b.disabled = true;
        msg.textContent = '';
        try {
            const res = await fetch(`${BOOKING_API}/api/me/waitlist`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ date: data.date, time: data.time, cart: items })
            });
            const j = await res.json();
            if (j.success) { b.remove(); msg.style.color = '#00FF88'; }
            else b.disabled = false;
            msg.textContent = j.message || 'Не вдалося. Спробуйте ще раз.';
        } catch (e) {
            b.disabled = false;
            msg.textContent = 'Немає зв\'язку. Спробуйте ще раз.';
        }
    });
    return box;
}

// Назва гри з обраним місцем: «PlayStation 5 PRO №2»
const itemName = (i) => `${i.device}${i.place ? ' №' + i.place : ''}`;

// Вибір конкретної PS5. Не обрав — посадить адміністратор
function placeBox(data, items, mk, onPlace) {
    const box = mk('div', 'margin-top:12px;padding-top:12px;border-top:1px dashed rgba(0,240,255,.3)');
    box.appendChild(mk('div', 'color:#00F0FF;font-weight:700', 'Оберіть місце (PS5):'));
    if (data.placeNote) { const n = mk('div', 'margin-top:4px;color:#FFC857', data.placeNote); n.setAttribute('role', 'status'); box.appendChild(n); }
    data.places.forEach((p, k) => {
        const it = items[p.i];
        const row = mk('div', 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;align-items:center');
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', data.places.length > 1 ? `Місце для ${k + 1}-ї приставки` : 'Місце');
        if (data.places.length > 1) row.appendChild(mk('span', 'flex:1 0 100%', `${k + 1}-ша приставка:`.replace('2-ша', '2-га').replace('3-ша', '3-тя')));
        [0, 1, 2, 3].forEach((n) => {
            const mine = (it.place || 0) === n;
            const other = n > 0 && data.places.some((q) => q !== p && items[q.i].place === n);
            const free = n === 0 || (p.free.includes(n) && !other);
            const b = mk('button', `flex:1 1 auto;max-width:120px;min-height:44px;padding:0 10px;font:600 14px "Noto Sans",sans-serif;border:1px solid ${mine ? '#00F0FF' : free ? '#4a5a62' : '#333'};background:${mine ? '#00F0FF' : 'none'};color:${mine ? '#000' : free ? '#fff' : '#8a8a8a'};cursor:${free ? 'pointer' : 'default'};${free ? '' : 'text-decoration:line-through'}`,
                n === 0 ? 'Будь-де' : `№${n}`);
            if (n) b.setAttribute('aria-label', `PS5 №${n}`);
            b.type = 'button';
            b.disabled = !free;
            if (!free) b.title = other ? 'Ви вже обрали її для іншої приставки' : 'Зайнята на цей час';
            b.setAttribute('aria-pressed', String(mine));
            b.addEventListener('click', () => onPlace(p.i, n || undefined));
            row.appendChild(b);
        });
        box.appendChild(row);
    });
    return box;
}
// Обране місце вже зайняте на новий час: знімаємо вибір і кажемо про це
function dropLostPlaces(data, items, store) {
    if (!data || !data.placeNote) return;
    const lost = (data.places || []).filter((p) => items[p.i].place && !p.free.includes(items[p.i].place));
    (lost.length ? lost : data.places || []).forEach((p) => { items[p.i].place = undefined; store(p.i, undefined); });
}

// Малює у `box` скільки вільно/зайнято, а якщо обране не вміщається, пояснення і найближчий вільний час
function renderAvailability(box, data, onPickTime, items, onPlace) {
    box.textContent = '';
    if (!data || !data.success || !data.resources) return;

    const mk = (tag, css, text) => {
        const el = document.createElement(tag);
        if (css) el.style.cssText = css;
        if (text !== undefined) el.textContent = text;
        return el;
    };

    const [hh, mm] = String(data.time).split(':').map(Number);
    const endMin = hh * 60 + mm + Math.round(data.hours * 60);
    const endStr = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;

    const wrap = mk('div', 'margin:0 0 15px;padding:12px;border:1px dashed rgba(0,240,255,.4);font-family:"Noto Sans",sans-serif;font-size:13px;line-height:1.5;color:#ccc');
    wrap.appendChild(mk('div', 'color:#00F0FF;font-weight:700;margin-bottom:8px', data.closed ? 'У цей день ми не працюємо' : `Вільні місця ${data.time}–${endStr}:`));

    const chips = mk('div', 'display:flex;flex-wrap:wrap;gap:6px');
    for (const key of ['ps5', 'oculus', 'vr2', 'vip']) {
        const r = data.resources[key];
        const color = r.free === 0 ? '#FF6A9A' : (r.busy > 0 ? '#FFC857' : '#00FF88');
        chips.appendChild(mk('span', `border:1px solid ${color};color:${color};padding:3px 10px`,
            `${AVAILABILITY_LABELS[key]}: вільно ${r.free}, зайнято ${r.busy}`));
    }
    if (!data.closed) wrap.appendChild(chips);

    if (data.open === false) {
        wrap.appendChild(mk('div', 'margin-top:8px;color:#FFC857', 'Клуб працює щодня з 10:00 до 22:00, останній запис на гру — о 21:00.'));
    }

    if (data.note && !(data.ok === false && data.message)) wrap.appendChild(mk('div', 'margin-top:8px;color:#FFC857', data.note));

    if (data.power && !data.power.block && !data.gen) {
        wrap.appendChild(mk('div', 'margin-top:8px;color:#FFC857', `⚡ За графіком з ${data.power.from} до ${data.power.to} можливе відключення світла. Бронювати можна: якщо світло все ж вимкнуть, час без світла не рахується.`));
    }
    if (data.price && data.price.off > 0) {
        wrap.appendChild(mk('div', 'margin-top:8px;color:#FFC857;font-weight:700', `Акція «${data.price.promo}»: −${data.price.off} грн. До сплати ${data.price.total} грн замість ${data.price.full} грн.`));
    }
    if (data.ok === false && data.message) {
        wrap.appendChild(mk('div', 'margin-top:8px;color:#FF6A9A', data.message));
        if (data.suggestions && data.suggestions.length && onPickTime) {
            const row = mk('div', 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px');
            for (const t of data.suggestions) {
                const b = mk('button', 'min-height:40px;padding:0 16px;background:none;border:1px solid #00F0FF;color:#00F0FF;font:600 14px "Noto Sans",sans-serif;cursor:pointer', t);
                b.type = 'button';
                b.addEventListener('click', () => onPickTime(t));
                row.appendChild(b);
            }
            wrap.appendChild(row);
        }
        if (data.wait && items && items.length) wrap.appendChild(waitBox(data, items, mk));
    } else if (data.ok === true && data.hasCart) {
        wrap.appendChild(mk('div', 'margin-top:8px;color:#00FF88', 'Для вашого замовлення місця є.'));
        if (onPlace && data.places && data.places.length) wrap.appendChild(placeBox(data, items, mk, onPlace));
    }
    box.appendChild(wrap);
}

// Підключає перевірку до пари полів дата/час. Повертає функцію «перевірити зараз».
function bindAvailability({ dateId, timeId, boxId, getCart, onData, setPlace }) {
    const dateEl = document.getElementById(dateId);
    const timeEl = document.getElementById(timeId);
    const box = document.getElementById(boxId);
    if (!dateEl || !timeEl || !box) return () => {};

    let timer = null;
    let seq = 0;

    const run = async () => {
        const date = dateEl.value;
        const time = timeEl.value;
        if (!date || !time) { box.textContent = ''; if (onData) onData(null); return; }
        const mine = ++seq;
        try {
            const items = getCart();
            const data = await fetchAvailability(date, time, items);
            if (mine !== seq) return; // відповідь застаріла: клієнт уже змінив вибір
            data.hasCart = items.length > 0;
            if (setPlace) dropLostPlaces(data, items, setPlace);
            const draw = () => renderAvailability(box, data, (t) => { timeEl.value = t; schedule(); }, items, setPlace && ((i, n) => {
                items[i].place = n; setPlace(i, n); data.placeNote = ''; draw(); schedule();
            }));
            draw();
            if (onData) onData(data);
        } catch (e) {
            if (mine === seq) box.textContent = '';
        }
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(run, 350); };

    dateEl.addEventListener('change', schedule);
    timeEl.addEventListener('change', schedule);
    return schedule;
}

// Головна сторінка: вікно бронювання з кошика
let refreshModalAvailability = () => {};
let promoOff = 0; // знижка за акцією на обраний час
document.addEventListener('DOMContentLoaded', () => {
    refreshModalAvailability = bindAvailability({
        dateId: 'date', timeId: 'time', boxId: 'availability-box',
        getCart: () => cart.map(i => ({ device: i.device, duration: i.duration, persons: i.persons, place: i.place })),
        setPlace: (i, n) => { if (cart[i]) { cart[i].place = n; saveCart(); } },
        // Знижка залежить від часу гри
        onData: (d) => {
            const off = d && d.price && cart.length ? d.price.off : 0;
            if (off !== promoOff) { promoOff = off; refreshBonusBox(); }
        }
    });
});

// =============================================
// 🕒 СТАТУС РОБОТИ КЛУБУ (щодня 10:00–22:00, Київський час)
// =============================================
const WORK_HOURS = { openHour: 10, closeHour: 22 }; // без вихідних

function updateWorkStatus() {
    const badge = document.getElementById('workStatusBadge');
    if (!badge) return;

    const textEl = badge.querySelector('.work-status-text');

    // Беремо точний поточний час у Києві незалежно від таймзони відвідувача
    const kyivParts = new Intl.DateTimeFormat('uk-UA', {
        timeZone: 'Europe/Kyiv',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(new Date());

    const hour = parseInt(kyivParts.find(p => p.type === 'hour').value, 10);
    const minute = parseInt(kyivParts.find(p => p.type === 'minute').value, 10);

    const isOpen = hour >= WORK_HOURS.openHour && hour < WORK_HOURS.closeHour;

    badge.classList.toggle('open', isOpen);
    badge.classList.toggle('closed', !isOpen);

    const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
    const plan = CLUB_CLOSED.find((c) => c.from <= day && day <= c.to), hm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    if (plan && plan.open) {
        const on = hm >= plan.open && hm < plan.close;
        badge.classList.toggle('open', on);
        badge.classList.toggle('closed', !on);
        textEl.textContent = on ? `Сьогодні працюємо до ${plan.close}` : `Зачинено · сьогодні ${plan.open}–${plan.close}`;
    } else if (plan) {
        badge.classList.replace('open', 'closed');
        textEl.textContent = 'Сьогодні не працюємо';
    } else if (isOpen) {
        textEl.textContent = `Працюємо до ${WORK_HOURS.closeHour}:00`;
    } else {
        textEl.textContent = `Зачинено · з ${WORK_HOURS.openHour}:00`;
    }
}

updateWorkStatus();
setInterval(updateWorkStatus, 60 * 1000); // оновлюємо щохвилини

// =============================================
// 🔔 КАСТОМНЕ СПОВІЩЕННЯ (замість браузерного alert)
// =============================================
function showNotification(message, type = 'info') {
    // Видаляємо попереднє сповіщення якщо є
    const existing = document.getElementById('cyber-notification');
    if (existing) existing.remove();

    const icons = {
        info:    '◈',
        success: '✓',
        error:   '✕',
        warning: '⚠',
    };

    const colors = {
        info:    '#00F0FF',
        success: '#00FF99',
        error:   '#FF0055',
        warning: '#FFD700',
    };

    const icon  = icons[type]  || icons.info;
    const color = colors[type] || colors.info;

    const el = document.createElement('div');
    el.id = 'cyber-notification';
    el.innerHTML = `
        <div class="cn-icon" style="color:${color}">${icon}</div>
        <div class="cn-text">${message}</div>
        <div class="cn-close" onclick="this.parentElement.remove()">✕</div>
    `;
    el.style.cssText = `
        position: fixed;
        top: 80px;
        right: 20px;
        z-index: 99999;
        background: #0a0a0a;
        border: 1px solid ${color};
        box-shadow: 0 0 20px ${color}55, 0 4px 30px rgba(0,0,0,0.8);
        padding: 16px 20px;
        max-width: 340px;
        min-width: 260px;
        display: flex;
        align-items: flex-start;
        gap: 12px;
        font-family: 'Noto Sans', sans-serif;
        clip-path: polygon(12px 0, 100% 0, 100% calc(100% - 12px), calc(100% - 12px) 100%, 0 100%, 0 12px);
        animation: cnSlideIn 0.3s cubic-bezier(0.16,1,0.3,1);
    `;

    // Стилі для внутрішніх елементів
    el.querySelector('.cn-icon').style.cssText = `
        font-size: 22px;
        line-height: 1;
        flex-shrink: 0;
        margin-top: 1px;
        text-shadow: 0 0 10px ${color};
    `;
    el.querySelector('.cn-text').style.cssText = `
        color: #eee;
        font-size: 14px;
        line-height: 1.5;
        flex: 1;
    `;
    el.querySelector('.cn-close').style.cssText = `
        color: #555;
        cursor: pointer;
        font-size: 14px;
        flex-shrink: 0;
        transition: color 0.2s;
        padding: 0 0 0 4px;
        line-height: 1;
    `;
    el.querySelector('.cn-close').onmouseenter = e => e.target.style.color = '#FF0055';
    el.querySelector('.cn-close').onmouseleave = e => e.target.style.color = '#555';

    // Додаємо CSS анімацію якщо ще немає
    if (!document.getElementById('cn-style')) {
        const style = document.createElement('style');
        style.id = 'cn-style';
        style.textContent = `
            @keyframes cnSlideIn {
                from { opacity:0; transform: translateX(40px); }
                to   { opacity:1; transform: translateX(0); }
            }
        `;
        document.head.appendChild(style);
    }

    document.body.appendChild(el);

    // Автозакривання через 4 секунди
    setTimeout(() => {
        if (el.parentElement) {
            el.style.transition = 'opacity 0.4s, transform 0.4s';
            el.style.opacity = '0';
            el.style.transform = 'translateX(40px)';
            setTimeout(() => el.remove(), 400);
        }
    }, 4000);
}

// Кастомний confirm (повертає Promise)
function showConfirm(message) {
    return new Promise(resolve => {
        const existing = document.getElementById('cyber-confirm');
        if (existing) existing.remove();

        const el = document.createElement('div');
        el.id = 'cyber-confirm';
        el.innerHTML = `
            <div class="cc-overlay"></div>
            <div class="cc-box">
                <div class="cc-icon">◈</div>
                <div class="cc-msg">${message}</div>
                <div class="cc-btns">
                    <button class="cc-ok">ОК</button>
                    <button class="cc-cancel">Скасувати</button>
                </div>
            </div>
        `;

        const overlay = el.querySelector('.cc-overlay');
        const box     = el.querySelector('.cc-box');
        const okBtn   = el.querySelector('.cc-ok');
        const cancelBtn = el.querySelector('.cc-cancel');

        overlay.style.cssText = `
            position:fixed; inset:0; background:rgba(0,0,0,0.75);
            backdrop-filter:blur(4px); z-index:99998;
        `;
        box.style.cssText = `
            position:fixed; top:50%; left:50%; transform:translate(-50%,-50%);
            z-index:99999; background:#0a0a0a; border:1px solid #00F0FF;
            box-shadow:0 0 30px #00F0FF44; padding:30px 28px;
            max-width:360px; width:90%; text-align:center;
            font-family:'Noto Sans',sans-serif;
            clip-path:polygon(16px 0,100% 0,100% calc(100% - 16px),calc(100% - 16px) 100%,0 100%,0 16px);
            animation:cnSlideIn 0.25s ease;
        `;
        el.querySelector('.cc-icon').style.cssText = `
            color:#00F0FF; font-size:28px; margin-bottom:12px;
            text-shadow:0 0 12px #00F0FF;
        `;
        el.querySelector('.cc-msg').style.cssText = `
            color:#eee; font-size:15px; line-height:1.6; margin-bottom:24px;
        `;
        el.querySelector('.cc-btns').style.cssText = `
            display:flex; gap:12px; justify-content:center;
        `;
        okBtn.style.cssText = `
            flex:1; padding:12px; background:#00F0FF; color:#000;
            border:none; font-weight:900; text-transform:uppercase;
            letter-spacing:1px; cursor:pointer; font-size:14px;
            clip-path:polygon(8px 0,100% 0,100% calc(100% - 8px),calc(100% - 8px) 100%,0 100%,0 8px);
            transition:background 0.2s;
        `;
        cancelBtn.style.cssText = `
            flex:1; padding:12px; background:transparent; color:#888;
            border:1px solid #333; font-weight:700; text-transform:uppercase;
            letter-spacing:1px; cursor:pointer; font-size:14px;
            clip-path:polygon(8px 0,100% 0,100% calc(100% - 8px),calc(100% - 8px) 100%,0 100%,0 8px);
            transition:border-color 0.2s, color 0.2s;
        `;

        okBtn.onmouseenter = () => okBtn.style.background = '#fff';
        okBtn.onmouseleave = () => okBtn.style.background = '#00F0FF';
        cancelBtn.onmouseenter = () => { cancelBtn.style.borderColor='#FF0055'; cancelBtn.style.color='#FF0055'; };
        cancelBtn.onmouseleave = () => { cancelBtn.style.borderColor='#333'; cancelBtn.style.color='#888'; };

        okBtn.onclick     = () => { el.remove(); resolve(true);  };
        cancelBtn.onclick = () => { el.remove(); resolve(false); };
        overlay.onclick   = () => { el.remove(); resolve(false); };

        document.body.appendChild(el);
    });
}

let cart = [];
let totalPrice = 0;

// Кошик пам'ятаємо, поки відкрита вкладка: інакше після переходу на іншу сторінку він порожній
const CART_KEY = 'levelCart';
function saveCart() {
    try { sessionStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) { /* приватний режим */ }
}
function restoreCart() {
    let saved = [];
    try { saved = JSON.parse(sessionStorage.getItem(CART_KEY)) || []; } catch (e) { return; }
    cart = Array.isArray(saved) ? saved.filter((i) => i && i.device && Number(i.price) >= 0) : [];
    totalPrice = cart.reduce((sum, i) => sum + Number(i.price), 0);
    renderCart();
}
document.addEventListener('DOMContentLoaded', restoreCart);
// Кнопка «Назад» показує сторінку з пам'яті браузера: кошик там міг застаріти
window.addEventListener('pageshow', (e) => { if (e.persisted) restoreCart(); });
let isSubmitting = false;

// === Скролл та Меню ===
document.addEventListener("DOMContentLoaded", () => {
  const menuToggle = document.querySelector(".menu-toggle");
  const menu = document.querySelector(".menu");

  if (menuToggle && menu) {
    menuToggle.addEventListener("click", () => {
      menu.classList.toggle("active");
      menuToggle.classList.toggle("active");
      // Блокуємо скрол сторінки коли меню відкрите
      document.body.style.overflow = menu.classList.contains("active") ? "hidden" : "";
    });

    menu.querySelectorAll("a").forEach(link => {
      link.addEventListener("click", () => {
        menu.classList.remove("active");
        menuToggle.classList.remove("active");
        document.body.style.overflow = "";
      });
    });

    document.addEventListener("click", (e) => {
      if (!menu.contains(e.target) && !menuToggle.contains(e.target)) {
        menu.classList.remove("active");
        menuToggle.classList.remove("active");
      }
    });
  }
});

// === Відкрити/Закрити бічну панель кошика ===
function toggleCart() {
    const sidebar = document.getElementById('cart-sidebar');
    const overlay = document.getElementById('cart-overlay');
    
    if(sidebar && overlay) {
        sidebar.classList.toggle('open');
        overlay.classList.toggle('open');
        if (sidebar.classList.contains('open')) {
            renderCart();
        }
    }
}

const emptyCartMessages = [
  "Якось тут порожньо...",
  "Сюди б додати щось...",
  "Все ще нічого...",
  "Забагато вільного простору...",
  "Ні на що не натякаю, але..."
];

function getRandomEmptyMessage() {
    const i = Math.floor(Math.random() * emptyCartMessages.length);
    return emptyCartMessages[i];
}

// === Оновлення відображення кошика ===
// Чи є в кошику товар, повʼязаний з VR (потребує підтвердження віку)
function cartHasVr() {
    const vrKeywords = ["VR", "VIP", "Oculus"];
    return cart.some(item =>
        vrKeywords.some(keyword => item.device.toLowerCase().includes(keyword.toLowerCase()))
    );
}

// Показує/ховає блок підтвердження віку (10+) залежно від вмісту кошика
function updateAgeConfirmVisibility() {
    const block = document.getElementById("age-confirm-block");
    if (!block) return;

    if (cartHasVr()) {
        block.classList.remove("hidden");
    } else {
        block.classList.add("hidden");
        const checkbox = document.getElementById("age-confirm-checkbox");
        if (checkbox) checkbox.checked = false; // скидаємо, щоб не залишалось "зайве" підтвердження
    }
}

function renderCart() {
    saveCart();
    const container = document.getElementById('cart-items-container');
    const totalEl = document.getElementById('cart-total-price');
    const countEl = document.getElementById('cart-count');
    const bookingTotal = document.getElementById('total-price'); 

    if(!container) return;

    container.innerHTML = '';
    
    if (cart.length === 0) {
        const message = getRandomEmptyMessage();
        container.innerHTML = `<p class="empty-msg">${message}</p><a class="cart-help" href="index.html?help=1">Допоможіть забронювати</a>`;
        if(countEl) { countEl.innerText = '0'; countEl.style.display = 'none'; }
        if(totalEl) totalEl.innerText = '0 грн';
        if(bookingTotal) bookingTotal.innerText = '0';
        updateAgeConfirmVisibility();
        return;
    }

    cart.forEach((item, index) => {
        const itemHTML = `
            <div class="cart-item">
                <div class="cart-item-info">
                    <h4>${item.device}</h4>
                    <p>${item.duration} год. / ${item.persons} ос.</p>
                </div>
                <div style="text-align: right;">
                    <div style="color: #00F0FF; font-weight: bold;">${item.price} грн</div>
                    <div class="cart-item-remove" onclick="removeFromCart(${index})">Видалити</div>
                </div>
            </div>
        `;
        container.innerHTML += itemHTML;
    });

    if(totalEl) totalEl.innerText = totalPrice + ' грн';
    if(countEl) { countEl.innerText = cart.length; countEl.style.display = ''; }
    if(bookingTotal) bookingTotal.innerText = totalPrice; 

    updateAgeConfirmVisibility();
}

// === Додавання товару ===
function addToCart(device, duration, persons, price) {
    cart.push({ device, duration, persons, price });
    totalPrice += price;
    renderCart(); 
    toggleCart(); 
}

// === Видалення товару ===
function removeFromCart(index) {
    totalPrice -= cart[index].price;
    cart.splice(index, 1); 
    renderCart();
}

// === Повна очистка ===
function clearCart() {
    cart = [];
    totalPrice = 0;
    renderCart();
}

// === Логіка карток (ціни, кнопки) ===
document.querySelectorAll(".card-v2").forEach(card => {
  const priceSpan = card.querySelector(".price-display span");
  if (!priceSpan) return; 

  // Беремо "справжню" ціну з єдиного джерела CLUB_PRICES за id картки.
  // Якщо картки немає в CLUB_PRICES (напр. нова картка) — використовуємо
  // data-one / data-two як запасний варіант.
  let baseOne, baseTwo;
  const readPrices = () => { switch (card.id) {
    case 'ps5-card':
      baseOne = CLUB_PRICES.ps5.one;
      baseTwo = CLUB_PRICES.ps5.two;
      break;
    case 'vip-card':
      baseOne = CLUB_PRICES.vip;
      baseTwo = CLUB_PRICES.vip;
      break;
    case 'psvr-card':
      baseOne = CLUB_PRICES.psvr2;
      baseTwo = CLUB_PRICES.psvr2;
      break;
    case 'oculus-card':
      baseOne = CLUB_PRICES.oculus;
      baseTwo = CLUB_PRICES.oculus;
      break;
    default:
      baseOne = +priceSpan.dataset.one || 0;
      baseTwo = +priceSpan.dataset.two || baseOne;
  } };
  readPrices();
  document.addEventListener('pricesupdated', () => { readPrices(); updateCardPrice(); });

  priceSpan.innerText = baseOne;

  let hours = 1;
  let players = 1;

  function updateCardPrice() {
    const currentPrice = players === 1 ? baseOne * hours : baseTwo * hours;
    priceSpan.innerText = currentPrice;
  }

  card.querySelectorAll(".btn-hour").forEach(btn => {
    btn.onclick = () => {
      card.querySelectorAll(".btn-hour").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      hours = parseInt(btn.textContent.trim());
      updateCardPrice();
    };
  });

  card.querySelectorAll(".player-option").forEach((btn, idx) => {
    btn.onclick = () => {
      card.querySelectorAll(".player-option").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      players = idx === 0 ? 1 : 2;
      updateCardPrice();
    };
  });

  const addBtn = card.querySelector(".btn-add");
  if(addBtn) {
      addBtn.onclick = () => {
        const device = card.querySelector("h3")?.innerText || "Послуга";
        const price = players === 1 ? baseOne * hours : baseTwo * hours;
        addToCart(device, hours, players, price);
      };
  }
});

// Власник змінив ціни: кошик рахуємо заново
document.addEventListener('pricesupdated', () => {
  if (!cart.length) return;
  cart = cart.map((i) => ({ ...(cartFromItems([i])[0] || i), place: i.place }));
  totalPrice = cart.reduce((sum, i) => sum + i.price, 0);
  renderCart();
});

// Акції на тихі години — над прайсом
function promoText(p) {
  const N = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'нд'], d = p.days.slice().sort((a, b) => a - b);
  const row = d.length > 2 && d[d.length - 1] - d[0] === d.length - 1;
  const days = d.length === 7 ? 'щодня' : row ? `${N[d[0] - 1]}–${N[d[d.length - 1] - 1]}` : d.map((x) => N[x - 1]).join(', ');
  const what = { all: 'на всі ігри', ps5: 'на PS5', vr: 'на VR', vip: 'на VIP кімнату' }[p.what] || '';
  return `${days}, ${p.from}–${p.to}, ${what}` + (p.until ? ` · до ${p.until.split('-').reverse().slice(0, 2).join('.')}` : '');
}
function renderPromos() {
  const at = document.querySelector('#pricing .cards-container');
  if (!at) return;
  const old = document.getElementById('promo-list');
  if (old) old.remove();
  if (!CLUB_PROMOS.length) return;
  const box = document.createElement('div');
  box.id = 'promo-list';
  CLUB_PROMOS.forEach((p) => {
    const row = document.createElement('div'), b = document.createElement('b'), t = document.createElement('strong'), s = document.createElement('span');
    b.textContent = `−${p.percent}%`; t.textContent = p.name; s.textContent = promoText(p);
    row.append(b, t, s);
    box.appendChild(row);
  });
  at.before(box);
}
document.addEventListener('DOMContentLoaded', renderPromos);
document.addEventListener('pricesupdated', renderPromos);

// === Оплата балами (лише для клієнтів, які увійшли) ===
let bonusInfo = null; // { balance, maxShare, percent } — береться з сервера при відкритті форми
async function refreshBonusBox(force) {
  const box = document.getElementById('bonus-box');
  if (!box) return;
  const hide = () => { box.hidden = true; box.textContent = ''; };
  // На день народження бонусів немає
  if (!cart.length || cart.some((i) => /^День народження/i.test(String(i.device || '')))) return hide();
  const user = await LevelAuth.me();
  if (!user) return hide();
  try {
    if (!bonusInfo || force) {
      const res = await fetch(`${BOOKING_API}/api/bonus`, { headers: LevelAuth.headers(), cache: 'no-store' });
      const d = await res.json();
      if (!d || !d.success) return hide();
      bonusInfo = { balance: d.balance, maxShare: d.rules.maxShare, percent: d.rules.percent, vouchers: d.vouchers || [], minReward: Math.min(...(d.rewards || []).map((r) => r.points), Infinity) };
    }
  } catch (e) { return hide(); }

  const total = Math.max(0, (Number(totalPrice) || 0) - promoOff);
  const pts = (n) => { const a = Math.abs(n) % 100, b = a % 10; return `${n} ${a > 10 && a < 20 ? 'балів' : b === 1 ? 'бал' : b >= 2 && b <= 4 ? 'бали' : 'балів'}`; };
  const canUse = Math.max(0, Math.min(bonusInfo.balance, Math.floor(total * bonusInfo.maxShare / 100)));
  const prev = document.getElementById('bonus-use');
  const checked = prev ? prev.checked : true;
  box.textContent = '';
  box.classList.toggle('mini', canUse <= 0);
  const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };

  let use = 0;
  if (canUse > 0) {
    const label = mk('label', 'bonus-use');
    const cb = mk('input'); cb.type = 'checkbox'; cb.id = 'bonus-use'; cb.checked = checked;
    cb.addEventListener('change', () => refreshBonusBox());
    const txt = mk('span');
    txt.append('Оплатити балами ', mk('b', '', `−${canUse} грн`));
    txt.appendChild(document.createElement('br'));
    txt.append(`У тебе ${pts(bonusInfo.balance)}. Балами можна оплатити до ${bonusInfo.maxShare}% суми.`);
    label.append(cb, txt);
    box.appendChild(label);
    use = cb.checked ? canUse : 0;
    const line = mk('div', 'bonus-line');
    line.append(mk('span', '', 'До сплати в клубі'), mk('span', '', `${total - use} грн`));
    box.appendChild(line);
  }
  const earn = Math.floor((total - use) * bonusInfo.percent / 100);
  if (earn > 0) {
    const line = mk('div', 'bonus-earn', 'Після гри отримаєте ');
    line.appendChild(mk('b', '', `+${pts(earn)}`));
    box.appendChild(line);
  }
  if (bonusInfo.vouchers.length) box.appendChild(mk('div', 'bonus-earn', `Є обміняна гра: ${bonusInfo.vouchers.map((v) => v.label).join(', ')}. Назвіть адміністратору телефон, і її спишуть`));
  else if (bonusInfo.balance >= bonusInfo.minReward) {
    const line = mk('div', 'bonus-earn', 'На рахунку ');
    line.append(mk('b', '', pts(bonusInfo.balance)), ' · ');
    const link = mk('a', '', 'обміняти на гру');
    link.href = 'account.html?view=client#bonus'; // view=client: щоб і адмін потрапив у свій кабінет, а не в панель
    line.appendChild(link);
    box.appendChild(line);
  }
  if (!box.childNodes.length) return hide();
  box.hidden = false;
}

// === Відкрити модальне вікно ===
function openModal() {
  if (cart.length === 0) {
    showNotification("Корзина порожня. Додайте товари перед бронюванням!", "warning");
    return;
  }
  const modal = document.getElementById("dateTimeModal");
  const particles = document.getElementById("particles-js");

  // Вікно бронювання є лише на головній: з інших сторінок переходимо туди, і воно відкриється само
  if (!modal) { location.href = "index.html?book=1"; return; }

  if (modal) {
    modal.style.display = "flex";
    document.body.style.overflow = "hidden"; 
    if(particles) particles.style.display = "none"; 
    updateAgeConfirmVisibility();
    refreshModalAvailability();
    prefillBookingForms();
    refreshBonusBox(true);
  }
}

// === Закрити модальне вікно ===
function closeModal() {
  const modal = document.getElementById("dateTimeModal");
  const particles = document.getElementById("particles-js"); 

  if (modal) {
    modal.style.display = "none";
    document.body.style.overflow = ""; 
    if(particles) particles.style.display = "block"; 
  }
}

// === Клік поза модальним вікном ===
window.addEventListener("click", (e) => {
  const modal = document.getElementById("dateTimeModal");
  if (e.target === modal) {
    closeModal();
  }
});

// === Відправка бронювання НА ТВІЙ СЕРВЕР ===
async function submitOrder() {
  if (isSubmitting) return;

  const date = document.getElementById("date")?.value;
  const time = document.getElementById("time")?.value;
  const name = document.getElementById("name")?.value || "Не вказано";
  const phone = document.getElementById("phone")?.value || "Не вказано";
  const comment = document.getElementById("comment")?.value || "Немає";

  if (!date || !time) {
    showNotification("Будь ласка, оберіть дату та час!", "warning"); return;
    return;
  }

  if (cart.length === 0) {
    showNotification("Корзина порожня!", "warning"); return;
    return;
  }

  // Перевірка підтвердження віку (10+) для товарів з VR
  const vrKeywords = ["VR", "VIP", "Oculus"];
  const hasVrItem = cart.some(item =>
    vrKeywords.some(keyword => item.device.toLowerCase().includes(keyword.toLowerCase()))
  );
  const ageCheckbox = document.getElementById("age-confirm-checkbox");

  if (hasVrItem && ageCheckbox && !ageCheckbox.checked) {
    showNotification("Будь ласка, підтвердіть, що всім гравцям VR є 10 років або більше!", "warning");
    return;
  }

  isSubmitting = true;
  const submitBtn = document.querySelector(".cyber-btn.confirm");
  if(submitBtn) submitBtn.innerText = "ВІДПРАВКА...";

  try {
    const orderData = {
      cart: cart,
      totalPrice: totalPrice,
      date: date,
      time: time,
      name: name,
      phone: phone,
      comment: comment,
      website: document.getElementById("hp-website")?.value || "",
      useBonus: !!document.getElementById("bonus-use")?.checked,
      formToken: await takeFormToken()
    };

    
   // Звертаємося до нашого бекенду на Render
    const response = await fetch(`${BOOKING_API}/api/book`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...LevelAuth.headers()
      },
      body: JSON.stringify(orderData)
    });

const data = await response.json();

    if (data.success) {
      // --- УВАГА: Заміни "level_vr_bot" на реальний юзернейм твого бота! ---
      const botUsername = "priwetabot"; 
      const orderId = data.orderId;

      const paidNote = data.bonusUsed > 0 ? ` Оплачено балами: ${data.bonusUsed} грн, до сплати в клубі: ${data.toPay} грн.` : Number(data.total) < totalPrice ? ` З акцією до сплати ${data.total} грн.` : '';
      bonusInfo = null;
      if (data.botLinked) {
        // Клієнт увійшов через Telegram: бот уже знає, кому писати
        showNotification(`✅ Бронювання #${orderId} створено!${paidNote} Підтвердження й нагадування прийдуть вам у Telegram.`, "success");
      } else {
        showNotification(`✅ Бронювання #${orderId} успішно створено!${paidNote}`, "success");
      }
      const userWantsBot = !data.botLinked && await showConfirm(`Перейти до Telegram-бота та отримати квиток із підтвердженням?`);
      
      if (userWantsBot) {
         // Перекидаємо клієнта в бота з його унікальним номером замовлення
         window.open(`https://t.me/${botUsername}?start=order_${orderId}${data.claimToken ? '_' + data.claimToken : ''}`, '_blank');
      }

      clearCart(); 
      closeModal(); 
    } else {
      // ТУТ БУЛА ПОМИЛКА: не вистачало цього рядка і дужок нижче
      throw new Error(data.message || "Помилка обробки на сервері");
    }

  } catch (error) {
    console.error("❌ Помилка відправки:", error);
    showNotification(`Помилка: ${error.message}`, "error");
  } finally {
    isSubmitting = false;
    prefetchFormToken(); // токен одноразовий: беремо новий для наступної спроби
    refreshModalAvailability(); // після відмови/успіху показуємо актуальні вільні місця
    if(submitBtn) submitBtn.innerText = "ПІДТВЕРДИТИ";
  }
}

// === Підписи «///ABOUT.US / Завантаження...»: друкуються й «завантажуються», коли до них догортали ===
document.addEventListener('DOMContentLoaded', () => {
  if (!('IntersectionObserver' in window) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  // Пари рядків: заголовок «///…» і наступний за ним рядок стану
  const pairs = [...document.querySelectorAll('.loading, .footer-coment > div')]
    .filter((el) => el.textContent.trim().startsWith('///') && el.nextElementSibling)
    .map((el) => ({ title: el, state: el.nextElementSibling }));
  if (!pairs.length) return;

  const DURATION = 2400;
  // Нерівномірний хід, як у справжнього завантаження: ривок, пауза, фініш
  const STEPS = [[0, 0], [0.15, 22], [0.3, 38], [0.45, 41], [0.6, 67], [0.8, 74], [1, 100]];
  const percentAt = (t) => {
    const i = Math.max(1, STEPS.findIndex(([at]) => t <= at));
    const [a, from] = STEPS[i - 1], [b, to] = STEPS[i];
    return Math.round(from + (to - from) * (t - a) / (b - a));
  };

  const jobs = new Map();
  pairs.forEach(({ title, state }) => {
    const name = title.textContent.trim();
    const label = state.textContent.trim().replace(/\.+$/, '');
    const text = document.createElement('span');
    const bar = document.createElement('span');
    const fill = document.createElement('i');
    const pct = document.createElement('span');
    bar.className = 'ld-bar';
    bar.appendChild(fill);
    // Висоту фіксуємо, щоб сторінка не смикалась
    [title, state].forEach((el) => { el.style.minHeight = el.offsetHeight + 'px'; el.style.whiteSpace = 'nowrap'; });
    title.textContent = '';
    state.textContent = '';
    state.append(text, bar, pct);
    state.classList.add('ld-wait');

    jobs.set(title, () => {
      const start = performance.now();
      state.classList.remove('ld-wait');
      const tick = (now) => {
        const t = Math.min(1, Math.max(0, (now - start) / DURATION));
        title.textContent = name.slice(0, Math.ceil(name.length * Math.min(1, t * 4)));
        const p = percentAt(t);
        text.textContent = label + '.'.repeat(t < 1 ? 1 + Math.floor(t * 9) % 3 : 3).padEnd(3, '\u00A0');
        fill.style.width = p + '%';
        pct.textContent = p + '%';
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  });

  const seen = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (!e.isIntersecting) return;
    seen.unobserve(e.target);
    jobs.get(e.target)();
  }), { rootMargin: '0px 0px -12% 0px' });
  jobs.forEach((_, el) => seen.observe(el));
});

// «Повторити гру» з кабінету (?again=номер) і «Забронювати» з листа очікування (?wait=номер):
// кладемо ті самі послуги в кошик за нинішніми цінами і відкриваємо вікно бронювання
function cartFromItems(items) {
  const P = CLUB_PRICES;
  return (items || []).map((i) => {
    const device = String(i.device || ''), persons = Number(i.persons) >= 2 ? 2 : 1;
    const duration = Math.min(12, Math.max(1, Math.round(Number(i.duration) || 1)));
    const hour = /^VIP/i.test(device) ? P.vip : /^Oculus/i.test(device) ? P.oculus : /^PS\s*VR/i.test(device) ? P.psvr2
      : /^PlayStation 5/i.test(device) ? (persons === 1 ? P.ps5.one : P.ps5.two) : null;
    return hour === null ? null : { device, duration, persons, price: hour * duration };
  }).filter(Boolean);
}
window.addEventListener('load', async () => {
  const url = new URL(location.href);
  const again = Number(url.searchParams.get('again')), wait = Number(url.searchParams.get('wait'));
  if (!(again || wait) || !document.getElementById('dateTimeModal')) return;
  url.searchParams.delete('again');
  url.searchParams.delete('wait');
  history.replaceState(null, '', url);
  const fail = (t) => showNotification(t, 'warning');
  const token = LevelAuth.getToken();
  if (!token) return fail('Увійдіть у кабінет, щоб продовжити бронювання.');
  try {
    const res = await fetch(`${BOOKING_API}${again ? '/api/me/bookings' : '/api/me/waitlist'}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    const j = await res.json();
    const src = again ? [...(j.past || []), ...(j.upcoming || [])].find((b) => b.id === again) : (j.list || []).find((w) => w.id === wait);
    const items = src ? cartFromItems(src.items) : [];
    if (!items.length) return fail('Не вдалося знайти це замовлення. Оберіть гру на сторінці.');
    cart = items;
    totalPrice = cart.reduce((sum, i) => sum + i.price, 0);
    renderCart();
    if (wait) {
      const d = document.getElementById('date'), t = document.getElementById('time');
      if (d) d.value = src.date;
      if (t) t.value = src.time;
    }
    openModal();
  } catch (e) {
    fail('Немає зв\'язку. Спробуйте ще раз.');
  }
});

// Перехід із кошика іншої сторінки (index.html?book=1): одразу відкриваємо вікно бронювання
window.addEventListener('load', () => {
  const url = new URL(location.href);
  if (!url.searchParams.has('book') || !document.getElementById('dateTimeModal')) return;
  url.searchParams.delete('book');
  history.replaceState(null, '', url); // щоб після оновлення сторінки вікно не з'являлось знову
  openModal();
});
