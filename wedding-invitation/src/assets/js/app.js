/* The invitation's one script.
 *
 * The page is complete without it (plain HTML and CSS). This file adds: the cover, background
 * music, the photo viewer, the day count, copy buttons, the map-app links and the parts the owner
 * enters later (account numbers, contacts, the music choice) from GET /api/info.
 *
 * Rules kept throughout: no inline script, nothing from another host, and every piece of data is
 * written with textContent or setAttribute - never as markup.
 */
(function () {
  'use strict';

  var doc = document.documentElement;
  var body = document.body;
  doc.classList.add('js');

  function $(id) { return document.getElementById(id); }
  function on(el, type, fn, opts) { if (el) el.addEventListener(type, fn, opts || false); }
  function str(value) { return typeof value === 'string' ? value.trim() : ''; }

  var sheet = $('sheet');
  var cover = $('cover');
  var bgmButton = $('bgm');
  var audio = $('bgm-audio');
  var reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function setInert(el, value) {
    if (!el) return;
    el.inert = value;
    if (value) el.setAttribute('aria-hidden', 'true'); else el.removeAttribute('aria-hidden');
  }

  /* ------------------------------------------------------------------ scroll lock */

  var locks = 0;
  var lockedAt = 0;
  function lockScroll() {
    locks += 1;
    if (locks > 1) return;
    lockedAt = window.pageYOffset || doc.scrollTop || 0;
    body.style.top = -lockedAt + 'px';
    doc.classList.add('is-locked');
  }
  function unlockScroll() {
    if (locks === 0) return;
    locks -= 1;
    if (locks > 0) return;
    doc.classList.remove('is-locked');
    body.style.top = '';
    window.scrollTo(0, lockedAt);
  }

  /* ------------------------------------------------------------------ toast */

  var toast = $('toast');
  var toastTimer = 0;
  function say(message, ms) {
    if (!toast || !message) return;
    toast.textContent = message;
    toast.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove('is-on'); }, ms || 2000);
  }

  /* ------------------------------------------------------------------ copy */

  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px';
    var host = lightbox && !lightbox.hidden ? lightbox : body;
    host.appendChild(area);
    var previous = document.activeElement;
    var done = false;
    try {
      area.focus({ preventScroll: true });
      area.select();
      area.setSelectionRange(0, text.length);
      done = document.execCommand('copy');
    } catch (error) {
      done = false;
    }
    host.removeChild(area);
    if (previous && previous.focus) {
      try { previous.focus({ preventScroll: true }); } catch (error) { /* nothing to restore */ }
    }
    return done;
  }

  function copyText(text, message) {
    var ok = function () { say(message || '복사되었습니다'); };
    var failed = function () { say('복사하지 못했습니다. 길게 눌러 복사해 주세요.', 3200); };
    var fallback = function () { if (legacyCopy(text)) ok(); else failed(); };
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext !== false) {
      navigator.clipboard.writeText(text).then(ok, fallback);
    } else {
      fallback();
    }
  }

  /* ------------------------------------------------------------------ scroll reveal */

  var revealStarted = false;
  function startReveal() {
    if (revealStarted) return;
    revealStarted = true;
    var items = Array.prototype.slice.call(document.querySelectorAll('.reveal'));
    if (reduceMotion || !('IntersectionObserver' in window)) {
      items.forEach(function (el) { el.classList.add('is-in'); });
      return;
    }
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        observer.unobserve(entry.target);
      });
    }, { rootMargin: '0px 0px -6% 0px', threshold: 0.06 });
    items.forEach(function (el) { observer.observe(el); });
  }

  /* ------------------------------------------------------------------ background music */

  var music = {
    wanted: false,       // the guest wants music (set by a tap, cleared by a tap)
    heldByTab: false,    // paused because the tab went to the background
    heldByFilm: false,   // paused because the film is playing
  };

  function showMusic(playing) {
    if (!bgmButton) return;
    bgmButton.classList.toggle('is-on', playing);
    bgmButton.setAttribute('aria-pressed', playing ? 'true' : 'false');
    bgmButton.setAttribute('aria-label', playing ? '배경음악 끄기' : '배경음악 켜기');
  }

  function playMusic() {
    if (!audio) return;
    music.wanted = true;
    var started;
    try {
      started = audio.play();
    } catch (error) {
      started = null;
      music.wanted = false;
    }
    if (music.wanted) showMusic(true);   // answer the tap at once; the sound follows when the file has buffered
    if (started && typeof started.then === 'function') {
      started.then(null, function () {
        // refused by the browser (no tap yet) or the file could not be played
        if (audio.paused && !music.heldByTab && !music.heldByFilm) {
          music.wanted = false;
          showMusic(false);
        }
      });
    }
  }

  function stopMusic() {
    if (!audio) return;
    music.wanted = false;
    music.heldByTab = false;
    music.heldByFilm = false;
    audio.pause();
    showMusic(false);
  }

  /** Pause for a while (tab hidden, film playing) without forgetting that music was on. */
  function holdMusic(reason) {
    if (!audio || audio.paused) return;
    music[reason] = true;
    audio.pause();
    showMusic(false);
  }
  function releaseMusic(reason) {
    if (!audio || !music[reason]) return;
    music[reason] = false;
    if (music.wanted && !music.heldByTab && !music.heldByFilm && !document.hidden) playMusic();
  }

  /** Switch to the track the owner chose. Keeps playing when music is already on. */
  function setTrack(src) {
    if (!audio || !src) return;
    var current = audio.getAttribute('src') || '';
    if (current === src) return;
    var wasPlaying = !audio.paused;
    audio.setAttribute('src', src);
    if (wasPlaying) playMusic();
  }

  if (audio && bgmButton) {
    showMusic(false);
    on(audio, 'play', function () { showMusic(true); });
    on(audio, 'pause', function () { showMusic(false); });
    on(audio, 'error', function () { music.wanted = false; showMusic(false); });
    on(bgmButton, 'click', function () {
      if (audio.paused) {
        music.heldByTab = false;
        music.heldByFilm = false;
        playMusic();
      } else {
        stopMusic();
      }
    });
    on(document, 'visibilitychange', function () {
      if (document.hidden) holdMusic('heldByTab'); else releaseMusic('heldByTab');
    });
    on(window, 'pagehide', function () { holdMusic('heldByTab'); });
    on(window, 'pageshow', function () { if (!document.hidden) releaseMusic('heldByTab'); });
  }

  /* ------------------------------------------------------------------ cover */

  function openCover(withMusic) {
    if (!cover || cover.classList.contains('is-open')) return;
    if (withMusic) playMusic();          // inside the tap handler: this is what lets the phone play sound
    cover.classList.add('is-open');
    setInert(cover, true);
    setInert(sheet, false);
    if (bgmButton) setInert(bgmButton, false);
    unlockScroll();
    window.scrollTo(0, 0);
    var main = $('main');
    if (main) {
      try { main.focus({ preventScroll: true }); } catch (error) { main.focus(); }
    }
    setTimeout(startReveal, reduceMotion ? 0 : 420);
    setTimeout(function () { cover.hidden = true; }, reduceMotion ? 0 : 1700);
  }

  if (cover && sheet && $('open-btn')) {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    window.scrollTo(0, 0);
    lockScroll();
    setInert(sheet, true);
    if (bgmButton) setInert(bgmButton, true);
    cover.setAttribute('role', 'dialog');
    cover.setAttribute('aria-modal', 'true');
    cover.setAttribute('aria-labelledby', 'cover-title');
    on($('open-btn'), 'click', function () { openCover(true); });
    on($('open-quiet-btn'), 'click', function () { openCover(false); });
  } else {
    startReveal();
  }

  /* ------------------------------------------------------------------ film */

  var video = $('film-video');
  if (video) {
    var filmFrame = video.closest('.film__frame');
    var filmButton = $('film-play');
    var resumeTimer = 0;
    // Until the film is started the still is shown clean, with one round button; the player's own
    // bar (written in the HTML so the film works without this script) comes back with the first frame.
    var showControls = function (value) { if (filmButton) video.controls = value; };
    if (video.paused && !video.currentTime) showControls(false);
    on(filmButton, 'click', function () {
      if (filmFrame) filmFrame.classList.add('is-started');
      showControls(true);
      var started = video.play();
      if (started && typeof started.then === 'function') {
        // if the phone refuses, the player's own bar stays so the guest can start it there
        started.then(null, function () { if (video.paused && filmFrame) filmFrame.classList.add('is-started'); });
      }
      try { video.focus({ preventScroll: true }); } catch (error) { /* keep focus where it is */ }
    });
    on(video, 'play', function () {
      clearTimeout(resumeTimer);
      if (filmFrame) filmFrame.classList.add('is-started');
      showControls(true);
      holdMusic('heldByFilm');
    });
    var afterFilm = function () {
      // seeking pauses for a moment; only a real stop brings the music back
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(function () {
        if (video.paused || video.ended) releaseMusic('heldByFilm');
      }, 600);
    };
    on(video, 'pause', afterFilm);
    on(video, 'ended', afterFilm);
  }

  /* ------------------------------------------------------------------ photo viewer */

  var lightbox = $('lightbox');
  var viewer = null;
  if (lightbox) {
    viewer = (function () {
      var links = Array.prototype.slice.call(document.querySelectorAll('#gallery-grid .gal__item'));
      var photos = links.map(function (link, i) {
        var img = link.querySelector('img');
        return { src: link.getAttribute('href'), alt: (img && img.getAttribute('alt')) || '사진 ' + (i + 1) };
      });
      var count = photos.length;
      var stage = $('lb-stage');
      var track = $('lb-track');
      var counter = $('lb-count');
      var slides = Array.prototype.slice.call(track.querySelectorAll('.lb__slide img'));
      var closeButton = $('lb-close');
      var prevButton = $('lb-prev');
      var nextButton = $('lb-next');
      var index = 0;
      var isOpen = false;
      var opener = null;
      var pushed = false;
      var busy = false;
      var settleTimer = 0;
      var hideTimer = 0;

      if (count < 2) lightbox.classList.add('lb--single');

      function wrap(i) { return ((i % count) + count) % count; }

      function setSlide(img, photo) {
        if (!photo) { img.removeAttribute('src'); img.alt = ''; return; }
        if (img.getAttribute('src') !== photo.src) img.setAttribute('src', photo.src);
        img.alt = photo.alt;
      }

      function render() {
        setSlide(slides[1], photos[index]);
        setSlide(slides[0], count > 1 ? photos[wrap(index - 1)] : null);
        setSlide(slides[2], count > 1 ? photos[wrap(index + 1)] : null);
        slides[0].parentNode.setAttribute('aria-hidden', 'true');
        slides[2].parentNode.setAttribute('aria-hidden', 'true');
        counter.textContent = (index + 1) + ' / ' + count;
      }

      function place(px, animate) {
        track.classList.toggle('is-moving', !!animate);
        track.style.transform = px ? 'translate3d(' + px + 'px,0,0)' : '';
      }

      function go(step) {
        if (busy || count < 2) return;
        busy = true;
        var width = stage.clientWidth || window.innerWidth;
        var finish = function () {
          clearTimeout(settleTimer);
          track.removeEventListener('transitionend', finish);
          index = wrap(index + step);
          place(0, false);
          render();
          busy = false;
        };
        if (reduceMotion) { finish(); return; }
        track.addEventListener('transitionend', finish);
        settleTimer = setTimeout(finish, 420);
        place(-step * width, true);
      }

      function open(i, from) {
        if (isOpen || !count) return;
        isOpen = true;
        opener = from || document.activeElement;
        index = wrap(i);
        busy = false;
        clearTimeout(hideTimer);
        place(0, false);
        render();
        lightbox.hidden = false;
        void lightbox.offsetWidth;            // so the fade-in transition runs
        lightbox.classList.add('is-on');
        lockScroll();
        setInert(sheet, true);
        if (bgmButton) setInert(bgmButton, true);
        try {
          history.pushState({ invitePhoto: true }, '');
          pushed = true;
        } catch (error) {
          pushed = false;
        }
        closeButton.focus({ preventScroll: true });
      }

      function shut() {
        if (!isOpen) return;
        isOpen = false;
        pushed = false;
        lightbox.classList.remove('is-on');
        setInert(sheet, false);
        if (bgmButton) setInert(bgmButton, false);
        unlockScroll();
        hideTimer = setTimeout(function () { lightbox.hidden = true; }, reduceMotion ? 0 : 300);
        if (opener && opener.focus) {
          try { opener.focus({ preventScroll: true }); } catch (error) { /* the opener is gone */ }
        }
        opener = null;
      }

      /** Close from a button or a key: go back in history so the phone's back gesture stays in step. */
      function close() {
        if (!isOpen) return;
        if (pushed) history.back(); else shut();
      }

      on(window, 'popstate', function () { if (isOpen) shut(); });

      links.forEach(function (link, i) {
        on(link, 'click', function (event) {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
          event.preventDefault();
          open(i, link);
        });
      });
      on(closeButton, 'click', close);
      on(prevButton, 'click', function () { go(-1); });
      on(nextButton, 'click', function () { go(1); });

      on(lightbox, 'keydown', function (event) {
        if (!isOpen) return;
        if (event.key === 'Escape' || event.key === 'Esc') { event.preventDefault(); close(); return; }
        if (event.key === 'ArrowLeft') { event.preventDefault(); go(-1); return; }
        if (event.key === 'ArrowRight') { event.preventDefault(); go(1); return; }
        if (event.key !== 'Tab') return;
        // keep the focus inside the viewer
        var stops = [closeButton, prevButton, nextButton].filter(function (el) {
          return el && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden';
        });
        if (!stops.length) { event.preventDefault(); return; }
        var at = stops.indexOf(document.activeElement);
        event.preventDefault();
        var next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at === -1 || at === stops.length - 1 ? 0 : at + 1);
        stops[next].focus();
      });
      on(document, 'focusin', function (event) {
        if (isOpen && !lightbox.contains(event.target)) closeButton.focus({ preventScroll: true });
      });

      /* swipe left / right */
      var drag = null;
      function zoomed() { return !!(window.visualViewport && window.visualViewport.scale > 1.02); }
      on(stage, 'pointerdown', function (event) {
        if (!isOpen || busy || count < 2 || zoomed()) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, at: Date.now(), moved: false };
      });
      on(stage, 'pointermove', function (event) {
        if (!drag || event.pointerId !== drag.id) return;
        var dx = event.clientX - drag.x;
        var dy = event.clientY - drag.y;
        if (!drag.moved) {
          if (Math.abs(dx) < 8) return;
          if (Math.abs(dy) > Math.abs(dx)) { drag = null; return; }
          drag.moved = true;
          try { stage.setPointerCapture(drag.id); } catch (error) { /* not capturable */ }
        }
        drag.dx = dx;
        place(dx, false);
      });
      var endDrag = function (event) {
        if (!drag || event.pointerId !== drag.id) return;
        var current = drag;
        drag = null;
        if (!current.moved) return;
        var width = stage.clientWidth || window.innerWidth;
        var quick = Date.now() - current.at < 320 && Math.abs(current.dx) > 28;
        if (event.type !== 'pointercancel' && (Math.abs(current.dx) > width * 0.18 || quick)) {
          go(current.dx < 0 ? 1 : -1);
        } else {
          place(0, !reduceMotion);
        }
      };
      on(stage, 'pointerup', endDrag);
      on(stage, 'pointercancel', endDrag);
      on(stage, 'dragstart', function (event) { event.preventDefault(); });

      return { isOpen: function () { return isOpen; } };
    })();
  }

  /* ------------------------------------------------------------------ the day count (Asia/Seoul) */

  (function () {
    var box = $('dday');
    if (!box) return;
    var when = new Date(box.getAttribute('data-datetime') || '');
    if (isNaN(when.getTime())) return;
    var tag = $('dday-tag');
    var line = $('dday-text');
    var service = box.getAttribute('data-service') || '예식';
    var KST = 9 * 60 * 60 * 1000;
    var DAY = 24 * 60 * 60 * 1000;
    // Seoul keeps one offset all year, so its calendar day is simply (UTC + 9 h) cut to whole days.
    var seoulDay = function (date) { return Math.floor((date.getTime() + KST) / DAY); };
    var shown = null;

    function count(prefix, days, suffix) {
      line.textContent = '';
      line.appendChild(document.createTextNode(prefix));
      var number = document.createElement('em');
      number.textContent = String(days);
      line.appendChild(number);
      line.appendChild(document.createTextNode(suffix));
    }

    function update() {
      var days = seoulDay(when) - seoulDay(new Date());
      if (days === shown) return;
      shown = days;
      if (days > 0) {
        tag.hidden = false;
        tag.textContent = 'D-' + days;
        count(service + '까지 ', days, '일 남았습니다');
      } else if (days === 0) {
        tag.hidden = false;
        tag.textContent = 'D-DAY';
        line.textContent = '오늘, 두 사람이 한 가정을 이룹니다';
      } else {
        tag.hidden = true;
        tag.textContent = '';
        line.textContent = '함께 축복해 주셔서 감사합니다';
      }
      box.hidden = false;
    }
    update();
    on(document, 'visibilitychange', function () { if (!document.hidden) update(); });
  })();

  /* ------------------------------------------------------------------ location */

  on($('copy-addr'), 'click', function () {
    var button = $('copy-addr');
    var text = button.getAttribute('data-copy') || ($('addr') ? $('addr').textContent.trim() : '');
    if (text) copyText(text, button.getAttribute('data-copied') || '복사되었습니다');
  });

  (function () {
    var link = document.querySelector('[data-app="tmap"]');
    if (!link) return;
    on(link, 'click', function () {
      // The link itself opens the app. If the page is still in front a moment later, nothing answered.
      var left = false;
      var leave = function () { left = true; };
      var hidden = function () { if (document.hidden) left = true; };
      window.addEventListener('pagehide', leave);
      window.addEventListener('blur', leave);
      document.addEventListener('visibilitychange', hidden);
      setTimeout(function () {
        window.removeEventListener('pagehide', leave);
        window.removeEventListener('blur', leave);
        document.removeEventListener('visibilitychange', hidden);
        if (!left && !document.hidden) say(link.getAttribute('data-missing') || '티맵 앱에서 열립니다', 3000);
      }, 1500);
    });
  })();

  /* ------------------------------------------------------------------ share */

  function pageUrl() {
    var canonical = document.querySelector('meta[property="og:url"]');
    var declared = canonical && canonical.getAttribute('content');
    // on the published site the canonical address is the one to pass on; elsewhere, this page's own
    try {
      if (declared && new URL(declared).origin === location.origin) return declared;
    } catch (error) { /* fall through */ }
    return location.origin + location.pathname;
  }
  function copyLink() { copyText(pageUrl(), '청첩장 주소가 복사되었습니다'); }

  on($('copy-link'), 'click', copyLink);
  (function () {
    var button = $('share-btn');
    if (!button) return;
    if (typeof navigator.share !== 'function') return;   // the copy button beside it is the fallback
    button.hidden = false;
    on(button, 'click', function () {
      var data = { title: document.title, url: pageUrl() };
      var description = document.querySelector('meta[name="description"]');
      if (description && description.getAttribute('content')) data.text = description.getAttribute('content');
      var shared;
      try {
        shared = navigator.share(data);
      } catch (error) {
        copyLink();
        return;
      }
      if (shared && typeof shared.then === 'function') {
        shared.then(null, function (error) {
          if (!error || error.name !== 'AbortError') copyLink();   // closing the share sheet is not a failure
        });
      }
    });
  })();

  /* ------------------------------------------------------------------ what the owner entered */

  function list(value) { return Array.isArray(value) ? value : []; }

  function renderAccounts(accounts) {
    var section = $('gift');
    var template = $('tpl-account');
    if (!section || !template || !template.content) return;
    var total = 0;
    Array.prototype.forEach.call(section.querySelectorAll('.acc[data-side]'), function (group) {
      var side = group.getAttribute('data-side');
      var rows = list(accounts && accounts[side]).filter(function (row) { return row && str(row.number); });
      var holderList = group.querySelector('.acc__list');
      holderList.textContent = '';
      rows.forEach(function (row) {
        var item = template.content.firstElementChild.cloneNode(true);
        var role = item.querySelector('.acc__role');
        var holder = item.querySelector('.acc__holder');
        var bank = item.querySelector('.acc__bank');
        var number = item.querySelector('.acc__no');
        var button = item.querySelector('.acc__copy');
        var numberText = str(row.number);
        var holderText = str(row.holder);
        role.textContent = str(row.role);
        role.hidden = !str(row.role);
        holder.textContent = holderText;
        holder.hidden = !holderText;
        item.querySelector('.acc__who').hidden = !str(row.role) && !holderText;
        bank.textContent = str(row.bank);
        bank.hidden = !str(row.bank);
        number.textContent = numberText;
        if (numberText.length > 16) number.classList.add('is-long');
        button.setAttribute('aria-label', [str(row.bank), holderText, '계좌번호 복사'].filter(Boolean).join(' '));
        button.addEventListener('click', function () { copyText(numberText, '복사되었습니다'); });
        holderList.appendChild(item);
      });
      group.hidden = rows.length === 0;
      total += rows.length;
    });
    section.hidden = total === 0;
  }

  function renderContacts(contacts) {
    var box = $('contacts');
    var holder = $('contacts-list');
    var template = $('tpl-contact');
    if (!box || !holder || !template || !template.content) return;
    holder.textContent = '';
    var shown = 0;
    list(contacts).forEach(function (contact) {
      var phone = contact ? str(contact.phone).replace(/[^0-9+]/g, '') : '';
      if (phone.replace(/\D/g, '').length < 8) return;
      var item = template.content.firstElementChild.cloneNode(true);
      var role = str(contact.role);
      var name = str(contact.name);
      var who = [role, name].filter(Boolean).join(' ') || '연락처';
      item.querySelector('.contacts__role').textContent = role;
      item.querySelector('.contacts__role').hidden = !role;
      item.querySelector('.contacts__name').textContent = name;
      item.querySelector('.contacts__name').hidden = !name;
      var tel = item.querySelector('[data-act="tel"]');
      var sms = item.querySelector('[data-act="sms"]');
      tel.setAttribute('href', 'tel:' + phone);
      tel.setAttribute('aria-label', who + '에게 전화하기');
      sms.setAttribute('href', 'sms:' + phone);
      sms.setAttribute('aria-label', who + '에게 문자 보내기');
      holder.appendChild(item);
      shown += 1;
    });
    box.hidden = shown === 0;
  }

  function getJson(url) {
    if (!url || typeof fetch !== 'function') return Promise.resolve(null);
    return fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (data) { return data && typeof data === 'object' ? data : null; }, function () { return null; });
  }

  var siteUrl = doc.getAttribute('data-site');
  var infoUrl = doc.getAttribute('data-info');
  if (infoUrl) {
    Promise.all([getJson(infoUrl), audio ? getJson(siteUrl) : Promise.resolve(null)]).then(function (results) {
      var info = results[0];
      var site = results[1];
      if (!info) return;                         // offline or not set up: the page stays as it is
      renderAccounts(info.accounts);
      renderContacts(info.contacts);
      var chosen = str(info.bgm);
      if (chosen && site && site.music) {
        list(site.music.tracks).some(function (track) {
          if (!track || track.id !== chosen || !str(track.src) || track.src.charAt(0) !== '/') return false;
          setTrack(track.src);
          return true;
        });
      }
    });
  }
})();
