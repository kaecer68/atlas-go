/* ==========================================================================
   ATLAS-GO One-Pager — 互動與光影腳本
   1. 燈芯定位：依 object-cover 裁切即時計算燈在 section 座標 (供漸層遮罩)
   2. Hero 燈光影片：進出視窗自動播放/暫停（省資源）
   3. 滾動進場 reveal 動畫
   4. 舞台追光：柔和光斑跟隨目前閱讀的 section 標題
   5. Top Bar 主導覽 (mega menu + mobile menu)
   ========================================================================== */
(() => {
  'use strict';

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ------------------------------------------------------------------
     1. 燈芯定位
     hero-lighthouse-wide.jpg (1920x768) 的燈芯位於 (1416, 195)。
     img 以 object-cover + object-position:calc(70% + 40px) center 裁切（+40px = 燈塔右移對齊龍蝦尾巴垂直線），
     用同樣的數學推算燈芯在 section 中的像素座標。
     ------------------------------------------------------------------ */
  const LAMP = { x: 1416, y: 195, w: 1920, h: 768, posX: 0.7, posY: 0.5, shiftX: 40 };
  const heroMedia = document.querySelector('.hero-media');
  const heroImg = heroMedia ? heroMedia.querySelector('img') : null;

  const updateLampPosition = () => {
    if (!heroImg) return;
    const rect = heroImg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const scale = Math.max(rect.width / LAMP.w, rect.height / LAMP.h);
    const drawnW = LAMP.w * scale;
    const drawnH = LAMP.h * scale;
    const shiftX = window.innerWidth > 640 ? LAMP.shiftX : 0; // 手機版取消位移
    const offsetX = (rect.width - drawnW) * LAMP.posX + shiftX;
    const offsetY = (rect.height - drawnH) * LAMP.posY;
    const lampX = LAMP.x * scale + offsetX;
    const lampY = LAMP.y * scale + offsetY;
    heroMedia.style.setProperty('--lamp-x', `${lampX.toFixed(1)}px`);
    heroMedia.style.setProperty('--lamp-y', `${lampY.toFixed(1)}px`);
  };

  updateLampPosition();
  window.addEventListener('resize', updateLampPosition, { passive: true });
  if (heroImg && !heroImg.complete) {
    heroImg.addEventListener('load', updateLampPosition, { once: true });
  }

  /* ------------------------------------------------------------------
     2. Hero 光效：離開視窗時暫停所有 CSS 動畫（省電，回來自動恢復）
     ------------------------------------------------------------------ */
  const heroLight = document.querySelector('.hero-light');
  if (heroLight && !reduceMotion) {
    new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          heroLight.classList.toggle('is-paused', !entry.isIntersecting);
        }
      },
      { threshold: 0.02 }
    ).observe(heroLight);
  }

  if (reduceMotion) return; // 以下皆為動態效果，尊重使用者偏好

  /* ------------------------------------------------------------------
     3. 滾動進場 reveal
     ------------------------------------------------------------------ */
  const revealTargets = [...document.querySelectorAll('[data-reveal]')];
  // 同層兄弟依序 stagger（模擬舞台燈依序打亮）
  const siblingGroups = new Map();
  for (const el of revealTargets) {
    const key = el.parentElement;
    const idx = siblingGroups.get(key) || 0;
    siblingGroups.set(key, idx + 1);
    el.style.transitionDelay = `${Math.min(idx * 70, 420)}ms`;
    el.classList.add('reveal');
  }
  if (revealTargets.length > 0) {
    const revealObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            revealObserver.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.12, rootMargin: '0px 0px -6% 0px' }
    );
    revealTargets.forEach((el) => revealObserver.observe(el));
  }

  /* ------------------------------------------------------------------
     4. 舞台追光（話劇式 follow spot）
     追蹤「目前閱讀中的 section」的標題區塊，以 rAF 線性插值滑過去。
     ------------------------------------------------------------------ */
  const spotlight = document.querySelector('.stage-spotlight');
  if (!spotlight) return;

  let targetX = window.innerWidth * 0.5;
  let targetY = window.innerHeight * 0.3;
  let currentX = targetX;
  let currentY = targetY;
  let rafId = null;

  // 以 IntersectionObserver 找出「佔據視窗中央帶」的 section（不用 scroll listener）
  const aimAt = (section) => {
    const heading = section.querySelector('h2') || section;
    const hr = heading.getBoundingClientRect();
    targetX = Math.min(Math.max(hr.left + hr.width * 0.5, 120), window.innerWidth - 120);
    targetY = Math.min(Math.max(hr.top + hr.height * 0.5, 80), window.innerHeight - 80);
    if (rafId === null) rafId = requestAnimationFrame(tick);
  };

  const tick = () => {
    // 緩動追蹤（舞台燈不會瞬移，會「滑」過去）
    currentX += (targetX - currentX) * 0.045;
    currentY += (targetY - currentY) * 0.045;
    spotlight.style.setProperty('--spot-x', `${currentX.toFixed(1)}px`);
    spotlight.style.setProperty('--spot-y', `${currentY.toFixed(1)}px`);
    if (Math.abs(targetX - currentX) > 0.3 || Math.abs(targetY - currentY) > 0.3) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = null;
    }
  };

  const sectionObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) aimAt(entry.target);
      }
    },
    // 中央帶：只有穿過視窗 30%~70% 區間的 section 才會被追光
    { rootMargin: '-30% 0px -30% 0px' }
  );
  document
    .querySelectorAll('main > section')
    .forEach((s, i) => { if (i > 0) sectionObserver.observe(s); }); // 略過 hero

  window.addEventListener('resize', () => {
    targetX = Math.min(targetX, window.innerWidth - 120);
    if (rafId === null) rafId = requestAnimationFrame(tick);
  }, { passive: true });

  /* ------------------------------------------------------------------
     5. Top Bar 主導覽 (mega menu + mobile menu)
     - 桌面: click 切換 dropdown，hover 開啟 (mobile 用 click only)
     - 點外面或 Esc 關閉
     - 手機: 漢堡按鈕切換全螢幕 overlay
     ------------------------------------------------------------------ */
  const topbarMenuTriggers = document.querySelectorAll('.topbar__menu-trigger');
  const menuPanels = new Map();

  document.querySelectorAll('.topbar__menu-panel').forEach((panel) => {
    menuPanels.set(panel.id, panel);
  });

  let activeMenuId = null;
  let hoverTimeout = null;
  const isTouchDevice = matchMedia('(hover: none)').matches;

  const closeMenu = () => {
    if (activeMenuId === null) return;
    const panel = menuPanels.get(activeMenuId);
    if (panel) panel.hidden = true;
    document
      .querySelector(`.topbar__menu-trigger[aria-controls="${activeMenuId}"]`)
      ?.setAttribute('aria-expanded', 'false');
    activeMenuId = null;
  };

  const openMenu = (menuId) => {
    if (activeMenuId === menuId) return;
    closeMenu();
    const panel = menuPanels.get(menuId);
    if (!panel) return;
    panel.hidden = false;
    document
      .querySelector(`.topbar__menu-trigger[aria-controls="${menuId}"]`)
      ?.setAttribute('aria-expanded', 'true');
    activeMenuId = menuId;
  };

  topbarMenuTriggers.forEach((trigger) => {
    const menuId = trigger.getAttribute('data-menu-target');
    if (!menuId) return;

    if (!isTouchDevice) {
      const triggerItem = trigger.closest('.topbar__menu-item');
      if (triggerItem) {
        triggerItem.addEventListener('mouseenter', () => {
          if (hoverTimeout) clearTimeout(hoverTimeout);
          openMenu(menuId);
        });
        triggerItem.addEventListener('mouseleave', () => {
          hoverTimeout = setTimeout(() => {
            if (activeMenuId === menuId) closeMenu();
          }, 120);
        });
        const panel = menuPanels.get(menuId);
        if (panel) {
          panel.addEventListener('mouseenter', () => {
            if (hoverTimeout) clearTimeout(hoverTimeout);
          });
          panel.addEventListener('mouseleave', () => {
            hoverTimeout = setTimeout(() => {
              if (activeMenuId === menuId) closeMenu();
            }, 120);
          });
        }
      }
    }

    trigger.addEventListener('click', (e) => {
      e.preventDefault();
      if (activeMenuId === menuId) {
        closeMenu();
      } else {
        openMenu(menuId);
      }
    });
  });

  document.addEventListener('click', (e) => {
    if (activeMenuId === null) return;

    // 點擊 mega menu panel 內的 CTA 連結 → 關閉 menu（讓瀏覽器繼續執行連結跳轉）
    if (e.target.closest('.topbar__menu-cta-link')) {
      closeMenu();
      return;
    }

    if (e.target.closest('.topbar__menu-panel')) return;
    if (e.target.closest('.topbar__menu-trigger')) return;
    closeMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeMenuId !== null) closeMenu();
      const mobileMenu = document.getElementById('topbar-mobile-menu');
      if (mobileMenu && !mobileMenu.hidden) closeMobileMenu();
    }
  });

  const mobileMenu = document.getElementById('topbar-mobile-menu');
  const hamburgerBtn = document.querySelector('.topbar__hamburger');
  const mobileCloseBtn = mobileMenu?.querySelector('.topbar__mobile-close');

  const openMobileMenu = () => {
    if (!mobileMenu) return;
    mobileMenu.hidden = false;
    hamburgerBtn?.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
  };

  const closeMobileMenu = () => {
    if (!mobileMenu) return;
    mobileMenu.hidden = true;
    hamburgerBtn?.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
  };

  hamburgerBtn?.addEventListener('click', openMobileMenu);
  mobileCloseBtn?.addEventListener('click', closeMobileMenu);

  document.querySelectorAll('[data-mobile-link]').forEach((link) => {
    link.addEventListener('click', closeMobileMenu);
  });
})();
