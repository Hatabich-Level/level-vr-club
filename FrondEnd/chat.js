// =============================================
// 💬 ЧАТ З АДМІНІСТРАТОРОМ
// Клієнт пише звідси, адмін відповідає з програми PS Клуб.
// Працює і на сайті (кнопка внизу), і в застосунку (там його відкриває openChat).
// Гість теж може писати: його ключ лежить у цьому браузері
// =============================================
(() => {
    const API = 'https://level-vr-club.onrender.com', KEY = 'levelChat', APP = /\/app\.html$/.test(location.pathname);
    const mem = {};
    const get = (k) => { try { return localStorage.getItem(k) || mem[k] || ''; } catch (e) { return mem[k] || ''; } };
    const put = (k, v) => { mem[k] = v; try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) { /* приватний режим */ } };
    // Відкритий чат і недописаний текст переживають перехід на іншу сторінку
    const tab = (k, v) => { try { if (v === undefined) return sessionStorage.getItem(k) || ''; v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch (e) { /* приватний режим */ } return ''; };
    const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const btn = (cls, text, go) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = go; return b; };

    const st = el('style');
    st.textContent = `.lc-open{position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:900;display:flex;align-items:center;gap:8px;min-height:48px;padding:0 20px;border:0;background:#BB1552;color:#FCEAD6;font:700 16px 'Noto Sans',Arial,sans-serif;cursor:pointer;clip-path:polygon(10px 0,100% 0,100% calc(100% - 10px),calc(100% - 10px) 100%,0 100%,0 10px)}
.lc-open{transition:background-color .25s,color .25s}.lc-open:hover{background:#d61c61}.lc-open.dark{background:#0a0a0a}.lc-open.dark:hover{background:#26262b}.lc-open.cyan{background:#42BFDD;color:#0a0a0a}.lc-open.cyan:hover{background:#7ad6ec}.lc-open.cyan .lc-n{background:#0a0a0a;color:#fff}.lc-open svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2}
.lc-n{min-width:22px;padding:1px 6px;background:#FCEAD6;color:#BB1552;font-weight:800;font-size:14px;text-align:center;box-sizing:border-box}.lc-n:empty{display:none}
.lc-peek{position:fixed;right:18px;bottom:calc(76px + env(safe-area-inset-bottom));z-index:900;display:none;width:min(320px,calc(100vw - 28px));padding:12px 14px;border:1px solid #00CACA;border-left-width:3px;background:#0a0a0a;color:#fff;font:400 15px/1.4 'Noto Sans',Arial,sans-serif;text-align:left;cursor:pointer;box-sizing:border-box}
.lc-peek.on{display:block}.lc-peek b{display:block;color:#6ff0b4;font-size:14px}.lc-peek span{display:-webkit-box;margin-top:2px;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow-wrap:anywhere}
.lc-peek:hover{background:#132026}.lc-peek.app{right:14px;bottom:calc(88px + env(safe-area-inset-bottom))}
.lc{position:fixed;right:18px;bottom:18px;z-index:10002;display:none;flex-direction:column;width:380px;height:min(580px,calc(100vh - 36px));box-sizing:border-box;border:2px solid #00CACA;background:#0a0a0a;color:#fff;font:400 16px/1.45 'Noto Sans',Arial,sans-serif;text-align:left}
.lc.on{display:flex}.lc *{box-sizing:border-box}.lc button{font-family:inherit;cursor:pointer}.lc :focus-visible{outline:2px solid #FCEAD6;outline-offset:1px}
.lc-top{display:flex;align-items:flex-start;gap:10px;padding:14px 8px 12px 16px;border-bottom:1px solid #1d2a30}.lc-top>div{flex:1;min-width:0}
.lc-top b{display:block;font-size:18px}.lc .lc-top b:focus-visible{outline:0}.lc-top span{display:block;margin-top:2px;color:#B8C4CC;font-size:14px;line-height:1.35}.lc-top span.on{color:#6ff0b4}
.lc .lc-x{flex:none;min-height:40px;margin:-4px 6px 0 0;padding:0 12px;border:1px solid #2A3A42;background:none;color:#fff;font-size:14px}.lc .lc-x:hover{border-color:#00F0FF}
.lc-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:14px 16px}
.lc-msgs{display:flex;flex-direction:column;gap:8px}
.lc-end{padding:10px 16px;border-top:1px solid #1d2a30}.lc-end p{margin:0 0 10px;color:#fff;font-size:15px}.lc-end>div{display:flex;gap:8px;flex-wrap:wrap}.lc .lc-end button{min-height:44px;padding:0 14px;border:1px solid #2A3A42;background:none;color:#fff;font-size:15px}.lc .lc-end button:hover{border-color:#00F0FF}.lc .lc-end .yes{border-color:#BB1552;background:#BB1552;color:#FCEAD6;font-weight:700}
.lc-day{align-self:center;text-align:center;color:#8d9aa3;font-size:13px}
.lc-m{align-self:flex-start;max-width:85%;padding:9px 12px;border-left:3px solid #00CACA;background:#132026;color:#fff;font-size:16px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere}
.lc-m.me{align-self:flex-end;border-left:0;border-right:3px solid #BB1552;background:#2a1019}
.lc-m small{display:block;margin-top:3px;color:#A9B4BC;font-size:12px}
.lc-hint{margin:0;color:#B8C4CC;font-size:15px}
.lc-form{padding:12px 16px calc(14px + env(safe-area-inset-bottom));border-top:1px solid #1d2a30}
.lc-form label{display:block;margin-bottom:10px;color:#B8C4CC;font-size:14px}
.lc .lc-form input,.lc .lc-form textarea{display:block;width:100%;margin:0;padding:11px 12px;border:1px solid #2A3A42;border-radius:0;background:#11181c;color:#fff;font:400 16px/1.35 'Noto Sans',Arial,sans-serif;resize:none;outline:0}
.lc .lc-form input{margin-top:5px}.lc .lc-form input:focus,.lc .lc-form textarea:focus{border-color:#00F0FF}
.lc-row{display:flex;gap:8px;align-items:stretch}.lc-row textarea{flex:1;min-width:0;height:48px}
.lc .lc-go{flex:none;padding:0 16px;border:0;background:#BB1552;color:#FCEAD6;font-size:15px;font-weight:700}.lc .lc-go:disabled{opacity:.55;cursor:default}
.lc-err{margin:8px 0 0;color:#ff8fb0;font-size:14px}.lc-err:empty{display:none}
@media (max-width:600px){.lc{left:0;right:0;top:0;bottom:auto;width:auto;height:100vh;height:var(--lc-h,100dvh);border-width:2px 0 0}.lc-top{padding-top:calc(14px + env(safe-area-inset-top))}.lc-open{right:14px;bottom:calc(14px + env(safe-area-inset-bottom));width:48px;padding:0;justify-content:center}.lc-open span:first-of-type{display:none}.lc-open .lc-n{position:absolute;top:3px;right:3px;min-width:18px;padding:0 4px;font-size:12px}}`;
    document.head.appendChild(st);

    // Намалювати повідомлення. Цим самим користується перегляд переписки в адмінці
    const dayOf = (d) => d.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv', day: 'numeric', month: 'long' });
    function drawMessages(box, list, mine, readTo) {
        box.textContent = '';
        let day = '';
        const lastMine = list.filter((m) => !m.sys && mine(m)).pop();
        list.forEach((m) => {
            const d = new Date(m.at), k = dayOf(d), b = el('div', 'lc-m' + (mine(m) ? ' me' : ''), m.text);
            if (k !== day) { day = k; box.appendChild(el('div', 'lc-day', k)); }
            if (m.sys) { box.appendChild(el('div', 'lc-day', m.text + ', ' + d.toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }))); return; }
            b.appendChild(el('small', '', (m.who ? m.who + ', ' : '') + d.toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }) + (m === lastMine && readTo >= m.id ? ' · прочитано' : '')));
            box.appendChild(b);
        });
    }
    window.drawChatMessages = drawMessages;

    let box, title, state, list, msgsBox, hint, nameRow, nameIn, input, goBtn, err, end, form, opener, badge, peek, timer = 0, busyTill = 0;
    let msgs = [], readTo = 0, exists = false, account = false, busy = false, asking = false, first = true, sendKey = '';
    const isOpen = () => !!box && box.classList.contains('on');

    async function call(path, body) {
        const h = { 'Content-Type': 'application/json' }, t = get('levelAuthToken');
        if (t) h.Authorization = 'Bearer ' + t;
        const r = await fetch(API + path, { method: 'POST', headers: h, body: JSON.stringify({ token: get(KEY), ...body }), cache: 'no-store' });
        const j = await r.json().catch(() => null);
        if (!j) throw new Error('server');
        return j;
    }
    function setBadge(n, last) {
        peek.classList.toggle('on', !!(n && last && !isOpen()));
        if (n && last) { peek.textContent = ''; peek.append(el('b', '', 'Адміністратор відповів'), el('span', '', last)); }
        if (badge && !admin) { badge.textContent = n ? String(n) : ''; opener.setAttribute('aria-label', n ? `Чат з адміністратором, нових: ${n}` : 'Чат з адміністратором'); }
        document.querySelectorAll('[data-chat-new]').forEach((x) => { x.textContent = n ? `Нових відповідей: ${n}` : ''; });
    }
    // Кнопка не зливається з тим, що під нею: рожева, а на рожевому — чорна чи блакитна
    const SKINS = [['', [187, 21, 82]], ['dark', [10, 10, 10]], ['cyan', [66, 191, 221]]];
    const lum = (c) => c.map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
    const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    function under(x, y) {
        for (const n of document.elementsFromPoint(x, y)) {
            if (n.closest('.lc-open, .lc-peek, .lc')) continue;
            const c = (getComputedStyle(n).backgroundColor.match(/[\d.]+/g) || []).map(Number);
            if (c.length >= 3 && (c.length < 4 || c[3] > 0.6)) return c.slice(0, 3);
        }
        return [5, 5, 5];
    }
    let paintAt = 0;
    function paint() {
        paintAt = 0;
        const q = opener.getBoundingClientRect();
        if (!q.width) return;
        const L = [[q.left - 4, q.top + 4], [q.left - 4, q.bottom - 4], [q.left + q.width / 2, q.top - 4], [q.left + q.width / 2, q.top + q.height / 2], [q.right - 4, q.bottom + 4]].map(([x, y]) => under(x, Math.min(y, innerHeight - 1)));
        const best = SKINS.map(([k, c]) => [k, Math.min(...L.map((b) => contrast(c, b)))]);
        const pick = best.find((b) => b[1] >= 2) || best.sort((a, b) => b[1] - a[1])[0];
        SKINS.forEach(([k]) => k && opener.classList.toggle(k, k === pick[0]));
    }
    const repaint = () => { if (opener && !paintAt) paintAt = requestAnimationFrame(paint); };
    // Адмін: та сама кнопка веде до переписок клієнтів в адмінці
    let admin = false;
    function forAdmin(n) {
        if (!admin) {
            admin = true; opener.classList.add('adm'); opener.querySelector('span').textContent = 'Чати клієнтів';
            opener.onclick = () => { if (window.showAdminChats) showAdminChats(); else location.href = 'account.html?chats=1'; };
        }
        badge.textContent = n ? String(n) : ''; opener.setAttribute('aria-label', n ? `Чати клієнтів, нових: ${n}` : 'Чати клієнтів');
    }
    async function poll() {
        clearTimeout(timer);
        if (asking) return;
        asking = true;
        const open = isOpen();
        try {
            if (open || !document.hidden) {
                const after = msgs.length ? msgs[msgs.length - 1].id : 0, j = await call('/api/chat', { open, after });
                if (j.success) {
                    exists = j.exists; account = j.account;
                    if (j.admin && opener) forAdmin(j.waiting);
                    if (account && get(KEY)) put(KEY, ''); // переписка вже в акаунті
                    if (j.closedTo) msgs = msgs.filter((m) => m.id > j.closedTo); // чат закрили на іншому пристрої
                    if (open) {
                        if (!exists && msgs.length) msgs = [];
                        const known = new Set(msgs.map((m) => m.id)), fresh = j.messages.filter((m) => !known.has(m.id));
                        msgs = msgs.concat(fresh);
                        draw(j, fresh.length || first || readTo !== j.readTo || !msgs.length);
                    }
                    setBadge(isOpen() ? 0 : j.unread, j.last);
                }
            }
        } catch (e) {
            if (open && first) { hint.textContent = "Немає зв'язку. Пробую ще раз. Можна зателефонувати: 098 589 73 88."; hint.style.display = ''; }
        }
        asking = false;
        plan();
    }
    // Відкритий чат перевіряємо часто, щойно згорнутий — раз на 15 секунд (чекаємо відповідь), далі раз на хвилину
    function plan() { clearTimeout(timer); if (isOpen()) timer = setTimeout(poll, 4000); else if (exists || admin) timer = setTimeout(poll, Date.now() < busyTill ? 15000 : 60000); }
    document.addEventListener('visibilitychange', () => { if (!document.hidden && (exists || admin || isOpen())) poll(); });

    function draw(j, redraw) {
        state.textContent = j.status; state.className = j.online ? 'on' : '';
        nameRow.style.display = exists || account ? 'none' : '';
        form.style.display = j.blocked ? 'none' : ''; if (j.blocked) hint.textContent = '';
        hint.style.display = msgs.length || j.blocked ? 'none' : '';
        if (!msgs.length) endAsk(false); else end.style.display = '';
        hint.textContent = 'Запитайте про ігри, ціни, вільний час чи день народження. Відповідь з’явиться тут.' + (account ? '' : ' Відкривайте чат із цього самого браузера.');
        if (redraw) {
            const stick = first || list.scrollHeight - list.scrollTop - list.clientHeight < 80;
            readTo = j.readTo; drawMessages(msgsBox, msgs, (m) => m.me, readTo);
            if (stick) list.scrollTop = list.scrollHeight;
        }
        first = false;
    }
    async function send() {
        if (busy) return;
        const text = input.value.trim(), name = nameIn.value.trim();
        err.textContent = '';
        if (!exists && !account && nameRow.style.display !== 'none' && name.length < 2) { err.textContent = 'Напишіть, як вас звати.'; nameIn.focus(); return; }
        if (!text) { err.textContent = 'Напишіть повідомлення.'; input.focus(); return; }
        busy = true; goBtn.disabled = true;
        if (!get('levelAuthToken') && !get(KEY)) put(KEY, rnd(24));
        sendKey = sendKey || rnd(12); // той самий ключ при повторі: повідомлення не подвоїться
        try {
            const j = await call('/api/chat/send', { text, name, key: sendKey });
            if (j.success) { if (input.value.trim() === text) { input.value = ''; tab('levelChatDraft', ''); } sendKey = ''; exists = true; nameRow.style.display = 'none'; list.scrollTop = list.scrollHeight; }
            else err.textContent = j.message || 'Не вдалося надіслати.';
            if (j.success) { while (asking) await new Promise((r) => setTimeout(r, 60)); await poll(); list.scrollTop = list.scrollHeight; }
        } catch (e) { err.textContent = "Немає зв'язку. Натисніть «Надіслати» ще раз."; }
        busy = false; goBtn.disabled = false; input.focus();
    }
    // «Закрити чат»: клієнт про все дізнався. Переписка зникає в нього, у адміна лишається
    function endAsk(on, text) {
        end.textContent = '';
        end.style.display = msgs.length ? '' : 'none';
        if (!on) { const b = btn('', 'Закрити чат', () => { err.textContent = ''; endAsk(true); end.querySelector('button').focus(); }); end.appendChild(el('div')).appendChild(b); return; }
        const answered = msgs.length && !msgs[msgs.length - 1].me, row = el('div');
        end.appendChild(el('p', '', text || (answered ? 'Дізналися все, що хотіли? Переписка зникне, а нове питання можна поставити будь-коли.' : 'Адміністратор ще не відповів. Якщо закрити чат, відповіді може не бути.')));
        row.append(btn('yes', 'Закрити чат', endChat), btn('', 'Залишити', () => { endAsk(false); input.focus(); }));
        end.appendChild(row);
    }
    async function endChat() {
        if (busy) return;
        busy = true; end.querySelectorAll('button').forEach((b) => { b.disabled = true; });
        let j = null;
        try { j = await call('/api/chat/close', { last: msgs.length ? msgs[msgs.length - 1].id : 0 }); } catch (e) { /* немає зв'язку — скажемо нижче */ }
        busy = false;
        if (j && j.success) {
            msgs = []; msgsBox.textContent = ''; input.value = ''; sendKey = ''; tab('levelChatDraft', ''); err.textContent = '';
            endAsk(false); setBadge(0); closeChat(); busyTill = 0; plan();
            return;
        }
        if (j && j.code === 'FRESH') { endAsk(false); err.textContent = j.message; poll(); } else endAsk(true, (j && j.message) || "Немає зв'язку. Спробуйте закрити ще раз.");
    }
    function build() {
        box = el('section', 'lc'); box.setAttribute('role', 'dialog'); box.setAttribute('aria-labelledby', 'lc-title');
        const top = el('div', 'lc-top'), head = el('div'), x = btn('lc-x', 'Згорнути', closeChat), row = el('div', 'lc-row');
        title = el('b', '', 'Чат з адміністратором'); title.id = 'lc-title'; title.tabIndex = -1;
        state = el('span', '', 'Підключаюся…'); x.setAttribute('aria-label', 'Згорнути чат');
        head.append(title, state); top.append(head, x);
        form = el('form', 'lc-form'); list = el('div', 'lc-list'); msgsBox = el('div', 'lc-msgs'); msgsBox.setAttribute('aria-live', 'polite'); hint = el('p', 'lc-hint'); hint.style.display = 'none'; list.append(hint, msgsBox);
        nameRow = el('label', '', 'Ваше ім’я'); nameIn = el('input'); nameIn.maxLength = 40; nameIn.autocomplete = 'given-name'; nameRow.appendChild(nameIn); nameRow.style.display = 'none';
        input = el('textarea'); input.maxLength = 1000; input.placeholder = 'Повідомлення'; input.setAttribute('aria-label', 'Повідомлення');
        input.value = tab('levelChatDraft'); input.addEventListener('input', () => { sendKey = ''; tab('levelChatDraft', input.value); });
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover:hover)').matches) { e.preventDefault(); send(); } });
        goBtn = el('button', 'lc-go', 'Надіслати'); goBtn.type = 'submit';
        err = el('p', 'lc-err'); err.setAttribute('role', 'alert');
        form.addEventListener('submit', (e) => { e.preventDefault(); send(); });
        row.append(input, goBtn); form.append(nameRow, row, err); end = el('div', 'lc-end'); end.style.display = 'none'; endAsk(false); box.append(top, list, end, form);
        box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeChat(); } });
        document.body.appendChild(box);
        // Клавіатура телефону не має закривати поле для тексту
        const vv = window.visualViewport;
        if (vv) { const fit = () => { box.style.setProperty('--lc-h', vv.height + 'px'); if (innerWidth <= 600) box.style.transform = `translateY(${vv.offsetTop}px)`; else box.style.transform = ''; if (isOpen()) list.scrollTop = list.scrollHeight; }; vv.addEventListener('resize', fit); vv.addEventListener('scroll', () => { if (innerWidth <= 600) box.style.transform = `translateY(${vv.offsetTop}px)`; }); fit(); }
    }
    function openChat(quiet) {
        if (!box) build();
        box.classList.add('on'); tab('levelChatOpen', '1'); if (opener) opener.style.display = 'none';
        setBadge(0); if (quiet !== true) title.focus({ preventScroll: true }); poll();
    }
    function closeChat() {
        box.classList.remove('on'); tab('levelChatOpen', ''); busyTill = Date.now() + 15 * 60000; if (opener) { opener.style.display = ''; opener.focus({ preventScroll: true }); }
        plan();
    }
    window.openChat = openChat;

    function start() {
        peek = btn('lc-peek' + (APP ? ' app' : ''), '', openChat); document.body.appendChild(peek);
        if (!APP) {
            opener = btn('lc-open', '', openChat);
            opener.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H11l-5 4v-4H4z"/></svg><span>Чат</span>';
            badge = el('span', 'lc-n'); opener.appendChild(badge); opener.setAttribute('aria-label', 'Чат з адміністратором');
            document.body.appendChild(opener);
            ['scroll', 'resize', 'load'].forEach((e) => window.addEventListener(e, repaint, { passive: true }));
            setInterval(repaint, 2000); // смужка про вихідні, меню чи вікно могли з'явитися без прокручування
            repaint();
        }
        if (new URLSearchParams(location.search).get('chat')) openChat();
        else if (tab('levelChatOpen') && innerWidth > 600) openChat(true); // на телефоні чат закрив би всю нову сторінку
        else if (get(KEY) || get('levelAuthToken')) poll();
    }
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start) : start();
})();
