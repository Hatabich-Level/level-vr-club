/* Level VR Club: реєстрація застосунку і пропозиція встановити його на телефон */
(function () {
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) {
    // У встановленому застосунку на сторінках сайту немає кнопки «Назад» (особливо на iPhone) — додаємо свою
    if (!/\/app\.html$/.test(location.pathname)) {
      const add = () => {
        const a = document.createElement('a');
        a.href = '/app.html#home'; a.textContent = '‹ Застосунок';
        a.style.cssText = 'position:fixed;left:12px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:99998;background:#050505;border:2px solid #00CACA;color:#00CACA;font:700 14px "Noto Sans",Arial;padding:10px 14px;text-decoration:none;box-shadow:0 0 14px rgba(0,202,202,.35)';
        document.body.appendChild(a);
      };
      document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', add) : add();
    }
    return;
  }
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (!mobile) return;
  const KEY = 'levelInstallAsk';
  // Пропонуємо один раз: щойно вікно показали, більше саме не з'являється — навіть якщо його не закривали кнопкою
  const asked = () => { try { return !!localStorage.getItem(KEY); } catch (e) { return true; } };
  const remember = () => { try { localStorage.setItem(KEY, String(Date.now())); return asked(); } catch (e) { return false; } };
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) && !/CriOS|FxiOS/i.test(navigator.userAgent);
  let deferred = null;

  function sheet(html) {
    if (document.getElementById('lvl-install') || asked() || !remember()) return;
    const st = document.createElement('style');
    st.textContent = '#lvl-install{position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#0c0c0e;border-top:2px solid #00CACA;box-shadow:0 -10px 40px rgba(0,202,202,.25);padding:20px 20px calc(24px + env(safe-area-inset-bottom));color:#fff;font-family:"Noto Sans",Arial,sans-serif;animation:lvlUp .35s ease}' +
      '@keyframes lvlUp{from{transform:translateY(100%)}}#lvl-install .r{display:flex;gap:14px;align-items:center}#lvl-install img{width:60px;height:60px;border-radius:14px}' +
      '#lvl-install p{font-size:15px;line-height:1.45;margin:14px 0 4px;color:#ddd}#lvl-install .b{display:block;width:100%;border:0;background:#C2185B;color:#fff;font:700 16px "Noto Sans",Arial;padding:14px;margin-top:14px;clip-path:polygon(0 0,calc(100% - 12px) 0,100% 12px,100% 100%,12px 100%,0 calc(100% - 12px));cursor:pointer}' +
      '#lvl-install .n{display:block;width:100%;background:none;border:0;color:#999;font-size:14px;margin-top:10px;padding:6px;cursor:pointer}#lvl-install ol{margin:10px 0 0;padding-left:22px;color:#ddd;font-size:15px;line-height:1.6}#lvl-install b{color:#00CACA}';
    document.head.appendChild(st);
    const d = document.createElement('div');
    d.id = 'lvl-install';
    d.innerHTML = '<div class="r"><img src="/icons/icon-192.png?v=2" alt=""><div><div style="font-weight:700;font-size:17px">Level VR Club</div><div style="color:#9aa;font-size:13px">застосунок клубу</div></div></div>' + html +
      '<button class="n" type="button">Не зараз</button>';
    document.body.appendChild(d);
    d.querySelector('.n').onclick = () => d.remove();
    const go = d.querySelector('.b');
    if (go) go.onclick = async () => {
      if (!deferred) return;
      deferred.prompt();
      try { await deferred.userChoice; } catch (e) {}
      deferred = null; d.remove();
    };
  }
  const text = '<p>Встановіть клуб на телефон: бронювання в один дотик, ваші бали завжди під рукою і нагадування перед грою.</p>';
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); deferred = e;
    setTimeout(() => sheet(text + '<button class="b" type="button">Встановити застосунок</button>'), 4000);
  });
  if (ios) {
    setTimeout(() => sheet(text + '<ol><li>Натисніть <b>«Поділитися»</b> <span style="font-size:18px">⎋</span> внизу екрана</li><li>Виберіть <b>«На початковий екран»</b></li><li>Натисніть <b>«Додати»</b></li></ol>'), 6000);
  }
  window.LevelInstall = { canPrompt: () => !!deferred, prompt: () => { if (deferred) { deferred.prompt(); deferred = null; } } };
})();
