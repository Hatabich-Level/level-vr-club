// =============================================
// 🔒 ЗАХИСТ ВІД КОПІЮВАННЯ
// Текст не виділяється, картинки не зберігаються й не перетягуються.
// Це перешкода для випадкового копіювання: людину, яка знає, як влаштовані сайти, це не зупинить.
// Копіювати можна те, що потрібно клієнтам: телефон, пошту, адресу, чат, свої броні й коди.
// =============================================
(() => {
    const FREE = 'input,textarea,select,[contenteditable],a[href^="tel:"],a[href^="mailto:"],.navigation > span,.lc-msgs,.copy-ok,#pg-book,#pg-bonus,#pg-me,#pg-adm,#sheetBox';
    const st = document.createElement('style');
    st.textContent = `body{-webkit-user-select:none;user-select:none}
:is(${FREE}),:is(${FREE}) *{-webkit-user-select:text;user-select:text}
:is(${FREE}) button{-webkit-user-select:none;user-select:none}
img{-webkit-touch-callout:none;-webkit-user-drag:none}`;
    document.head.appendChild(st);
    const at = (e) => (e.target instanceof Element ? e.target : document.body);
    const picture = (n) => !!n.closest('img,picture,svg,video,canvas');
    document.addEventListener('contextmenu', (e) => {
        const n = at(e);
        // Меню посилань лишається: люди відкривають сторінки в новій вкладці
        if (n.closest(FREE) || (n.closest('a[href]') && !picture(n))) return;
        e.preventDefault();
    });
    document.addEventListener('dragstart', (e) => { if (picture(at(e))) e.preventDefault(); });
    // Ctrl+S і Ctrl+U: зберегти сторінку та подивитися код. code — щоб працювало і з українською розкладкою
    document.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyS' || e.code === 'KeyU')) e.preventDefault(); });
})();
