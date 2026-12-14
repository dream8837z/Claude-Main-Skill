/* Owner's entry page (/admin): account numbers, contacts and the music choice.
 *
 * - The owner's key arrives in the URL fragment (#k=...), is kept in localStorage and is sent
 *   only in the Authorization header to same-origin /api/admin. It is never logged and never
 *   put in a URL query.
 * - Everything shown comes from textContent / DOM nodes; nothing is parsed as HTML.
 * - Checks here are hints for the person typing. The server decides what is valid.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'invite-owner-key';
  const KEY_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;
  const API_URL = '/api/admin';
  const SITE_URL = '/assets/site.json';
  const API_TIMEOUT_MS = 15000;
  const SITE_TIMEOUT_MS = 8000;
  const MAX_ROWS_PER_SIDE = 6;
  const CUSTOM_BANK = '__custom__';
  const BANKS = [
    'KB국민은행', '신한은행', '우리은행', '하나은행', 'NH농협은행', 'IBK기업은행', 'SC제일은행',
    '카카오뱅크', '토스뱅크', '케이뱅크', '새마을금고', '우체국', '신협', '수협은행',
    '부산은행', '경남은행', '대구은행(iM뱅크)', '광주은행', '전북은행', '제주은행', '산업은행', '씨티은행',
  ];
  const SIDES = ['bride', 'groom'];
  const WORDS = {
    bride: { side: '신부측', self: '신부', latin: 'Bride' },
    groom: { side: '신랑측', self: '신랑', latin: 'Groom' },
  };
  const PARENTS = [['father', '아버지'], ['mother', '어머니']];
  const TRACK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
  const MINUS_SIGN = String.fromCodePoint(0x2212);
  // anything the server would silently drop from an account number / a phone number
  const NOT_ACCOUNT_CHARS = new RegExp('[^0-9\\s\\p{Pd}' + MINUS_SIGN + ']', 'u');
  const NOT_PHONE_CHARS = new RegExp('[^0-9+.()\\s\\p{Pd}' + MINUS_SIGN + ']', 'u');

  const TEXT = {
    keyRefused: '이 링크(열쇠)로는 들어올 수 없습니다. 받으신 링크를 다시 열거나, 열쇠를 다시 입력해 주세요.',
    keyBroken: '링크가 온전하지 않습니다. 받으신 링크 전체를 다시 열어 주세요.',
    keyFormat: '열쇠의 모양이 맞지 않습니다. 받으신 링크를 그대로 열거나, 열쇠 전체를 붙여 넣어 주세요.',
    keyWrong: '열쇠가 맞지 않습니다. 다시 확인해 주세요.',
    keyOffline: '연결하지 못했습니다. 인터넷 연결을 확인하신 뒤 다시 눌러 주세요.',
    keyExpired: '열쇠가 더 이상 맞지 않아 저장하지 못했습니다. 받으신 링크를 다시 열거나 열쇠를 입력해 주세요. 적어 두신 내용은 이 화면을 닫지 않으면 그대로 남아 있습니다.',
    loggedOut: '이 기기에서 로그아웃했습니다. 다시 들어오시려면 받으신 링크를 열어 주세요.',
    offline: '인터넷 연결을 확인하신 뒤 다시 시도해 주세요.',
    badAnswer: '서버의 응답을 읽지 못했습니다. 잠시 후 다시 시도해 주세요.',
    neverSaved: '아직 저장한 내용이 없습니다',
    dirty: '아직 저장하지 않은 내용이 있습니다.',
    kept: '적어 두신 내용이 그대로 있습니다. ‘저장’을 눌러 주세요.',
    saved: '저장되었습니다',
    saveInvalid: '저장되지 않았습니다. 맨 위의 안내를 확인해 주세요.',
    saveFailed: '저장하지 못했습니다. 적으신 내용은 그대로 있으니, 잠시 후 다시 눌러 주세요.',
    saveOffline: '연결이 끊겨 저장하지 못했습니다. 적으신 내용은 그대로 있으니, 다시 눌러 주세요.',
    checkAgain: '입력 내용을 확인해 주세요.',
    confirmLogout: '아직 저장하지 않은 내용이 있습니다. 그대로 로그아웃할까요?',
    previewFailed: '미리듣기를 재생하지 못했습니다.',
    hintOtherChars: '숫자와 ‘-’ 외의 글자는 저장할 때 빠집니다.',
    hintShortNumber: '계좌번호가 조금 짧은 것 같습니다. 한 번 더 확인해 주세요.',
    hintBank: '은행을 골라 주세요.',
    hintHolder: '예금주를 적어 주세요.',
    hintShortPhone: '전화번호가 조금 짧은 것 같습니다. 한 번 더 확인해 주세요.',
    hintPhoneChars: '숫자와 ‘-’ 외의 글자는 저장할 때 빠집니다.',
  };

  const $ = (id) => document.getElementById(id);
  const dom = {
    views: { loading: $('view-loading'), key: $('view-key'), offline: $('view-offline'), form: $('view-form') },
    keyForm: $('key-form'),
    keyInput: $('key-input'),
    keyMessage: $('key-message'),
    keySubmit: $('key-submit'),
    offlineText: $('offline-text'),
    retry: $('retry'),
    offlineRekey: $('offline-rekey'),
    savedAt: $('saved-at'),
    summary: $('summary'),
    summaryText: $('summary-text'),
    summaryList: $('summary-list'),
    fields: $('fields'),
    accounts: $('accounts'),
    contacts: $('contacts'),
    musicSection: $('sec-music'),
    musicNote: $('music-note'),
    tracks: $('tracks'),
    logout: $('logout'),
    savebar: $('savebar'),
    saveMsg: $('save-msg'),
    viewLink: $('view-link'),
    save: $('save'),
    audio: $('preview'),
  };

  const state = {
    view: 'loading',
    ticket: 0,          // guards against answers that arrive after the screen moved on
    memoryKey: '',      // used when localStorage is unavailable
    site: null,
    sitePromise: null,
    built: false,
    rows: { accounts: { bride: [], groom: [] }, contacts: [] },
    extras: { accounts: { bride: null, groom: null }, contacts: null },
    parents: null,      // <details> holding the parents' contact rows
    radios: [],
    playButtons: new Map(),
    storedBgm: '',
    snapshot: '',
    dirty: false,
    note: '',           // what the line above the save button currently says (see setNote)
    saving: false,
    playing: '',
    uid: 0,
  };

  /* ------------------------------------------------------------------ helpers */

  /** Create an element. Text always goes through textContent / text nodes. */
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) {
      if (value === false || value === null || value === undefined) continue;
      if (name === 'class') node.className = value;
      else if (name === 'text') node.textContent = value;
      else node.setAttribute(name, value === true ? '' : String(value));
    }
    for (const child of children) {
      if (child !== null && child !== undefined) node.append(child);
    }
    return node;
  }

  function clean(value, max) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function squash(value) {
    return String(value || '').replace(/\s+/g, '');
  }

  function digitCount(value) {
    return (String(value).normalize('NFKC').match(/[0-9]/g) || []).length;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function formatTime(iso, withYear) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const options = { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    if (withYear) options.year = 'numeric';
    try {
      return new Intl.DateTimeFormat('ko-KR', options).format(date);
    } catch {
      return date.toLocaleString();
    }
  }

  /* ------------------------------------------------------------------ the key */

  function readKey() {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored && KEY_PATTERN.test(stored)) return stored;
    } catch {
      // storage blocked: fall back to this page's memory
    }
    return state.memoryKey;
  }

  function writeKey(key) {
    state.memoryKey = key;
    try {
      window.localStorage.setItem(STORAGE_KEY, key);
    } catch {
      // kept in memory only
    }
  }

  function clearKey() {
    state.memoryKey = '';
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // nothing to remove
    }
  }

  /** Read "#k=<key>" once, then take it out of the address bar (and this history entry). */
  function takeKeyFromFragment() {
    const hash = window.location.hash || '';
    if (hash.length < 2) return { present: false, valid: false };
    let value = null;
    try {
      value = new URLSearchParams(hash.slice(1)).get('k');
    } catch {
      value = null;
    }
    if (value === null) return { present: false, valid: false };
    try {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    } catch {
      window.location.hash = '';
    }
    const key = value.trim();
    if (!KEY_PATTERN.test(key)) return { present: true, valid: false };
    writeKey(key);
    return { present: true, valid: true };
  }

  /* ------------------------------------------------------------------ network */

  /** Talk to /api/admin. Resolves to { status, data }; status 0 means "could not reach the server". */
  async function api(method, key, body) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const headers = { Accept: 'application/json', Authorization: 'Bearer ' + key };
      const init = {
        method,
        headers,
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await fetch(API_URL, init);
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      return { status: response.status, data };
    } catch {
      return { status: 0, data: null };
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function loadSite() {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), SITE_TIMEOUT_MS);
    let raw = null;
    try {
      const response = await fetch(SITE_URL, {
        cache: 'no-cache',
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      if (response.ok) raw = await response.json();
    } catch {
      raw = null;
    } finally {
      window.clearTimeout(timer);
    }
    return normaliseSite(raw);
  }

  /** Names, order and music from the build. Missing pieces become generic labels. */
  function normaliseSite(raw) {
    const site = {
      order: SIDES.slice(),
      people: { bride: { name: '', father: '', mother: '' }, groom: { name: '', father: '', mother: '' } },
      tracks: [],
      defaultTrack: '',
    };
    if (!isPlainObject(raw)) return site;

    if (Array.isArray(raw.order)) {
      const order = [];
      for (const side of raw.order) {
        if (SIDES.includes(side) && !order.includes(side)) order.push(side);
      }
      for (const side of SIDES) {
        if (!order.includes(side)) order.push(side);
      }
      site.order = order;
    }

    const people = isPlainObject(raw.people) ? raw.people : {};
    for (const side of SIDES) {
      const person = isPlainObject(people[side]) ? people[side] : {};
      site.people[side] = {
        name: clean(person.name, 20),
        father: clean(person.father, 20),
        mother: clean(person.mother, 20),
      };
    }

    const music = isPlainObject(raw.music) ? raw.music : {};
    for (const item of Array.isArray(music.tracks) ? music.tracks : []) {
      if (!isPlainObject(item) || typeof item.id !== 'string' || !TRACK_ID.test(item.id)) continue;
      if (site.tracks.some((track) => track.id === item.id)) continue;
      site.tracks.push({ id: item.id, title: clean(item.title, 80) || item.id, src: sameOriginUrl(item.src) });
    }
    if (typeof music.default === 'string' && site.tracks.some((track) => track.id === music.default)) {
      site.defaultTrack = music.default;
    }
    return site;
  }

  /** Only files of this site may be played. */
  function sameOriginUrl(value) {
    if (typeof value !== 'string' || !value) return '';
    try {
      const url = new URL(value, window.location.origin + '/');
      return url.origin === window.location.origin ? url.pathname + url.search : '';
    } catch {
      return '';
    }
  }

  /** The stored document, reduced to what this form understands. */
  function normaliseDoc(raw) {
    const doc = { accounts: { bride: [], groom: [] }, contacts: [], bgm: '', updatedAt: null };
    if (!isPlainObject(raw)) return doc;
    const accounts = isPlainObject(raw.accounts) ? raw.accounts : {};
    for (const side of SIDES) {
      for (const item of Array.isArray(accounts[side]) ? accounts[side] : []) {
        if (!isPlainObject(item)) continue;
        doc.accounts[side].push({
          role: clean(item.role, 16),
          bank: clean(item.bank, 20),
          number: clean(item.number, 40),
          holder: clean(item.holder, 20),
          show: item.show !== false,
        });
      }
    }
    for (const item of Array.isArray(raw.contacts) ? raw.contacts : []) {
      if (!isPlainObject(item)) continue;
      doc.contacts.push({
        role: clean(item.role, 16),
        name: clean(item.name, 20),
        phone: clean(item.phone, 24),
        show: item.show !== false,
      });
    }
    doc.bgm = clean(raw.bgm, 40);
    doc.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
    return doc;
  }

  /* ------------------------------------------------------------------ screens */

  function show(name) {
    state.view = name;
    for (const [key, node] of Object.entries(dom.views)) node.hidden = key !== name;
    if (name !== 'form') stopPreview();
  }

  function showKeyScreen(message, tone) {
    dom.keyMessage.textContent = message || '';
    dom.keyMessage.hidden = !message;
    dom.keyMessage.className = tone === 'info' ? 'alert alert--info' : 'alert';
    dom.keyMessage.setAttribute('role', tone === 'info' ? 'status' : 'alert');
    dom.keyInput.value = '';
    dom.keySubmit.disabled = false;
    show('key');
    window.scrollTo(0, 0);
  }

  function showOffline(message) {
    dom.offlineText.textContent = message || TEXT.offline;
    show('offline');
    window.scrollTo(0, 0);
  }

  /** Use the stored key: open the form, or explain why not. */
  async function enter() {
    const ticket = ++state.ticket;
    const key = readKey();
    if (!key) {
      showKeyScreen('');
      return;
    }
    show('loading');
    const result = await api('GET', key);
    if (ticket !== state.ticket) return;
    if (result.status === 200 && isPlainObject(result.data)) {
      await openForm(result.data, ticket);
    } else if (result.status === 401) {
      clearKey();
      showKeyScreen(TEXT.keyRefused);
    } else {
      showOffline(result.status === 0 ? TEXT.offline : TEXT.badAnswer);
    }
  }

  async function openForm(doc, ticket) {
    const site = await state.sitePromise;
    if (ticket !== state.ticket) return;
    const keepTyped = state.built && state.dirty; // the key was renewed mid-edit: do not throw the edits away
    if (!state.built) buildForm(site);
    if (keepTyped) {
      setNote('dirty', TEXT.kept);
    } else {
      applyDoc(doc);
      setNote('', '');
    }
    show('form');
    if (!keepTyped) window.scrollTo(0, 0);
  }

  async function submitKey(event) {
    event.preventDefault();
    if (dom.keySubmit.disabled) return;
    let value = dom.keyInput.value.trim();
    const marker = value.indexOf('#k=');
    if (marker >= 0) value = value.slice(marker + 3).split('&')[0].trim(); // the whole link was pasted
    if (!KEY_PATTERN.test(value)) {
      showKeyMessage(TEXT.keyFormat);
      dom.keyInput.focus();
      return;
    }
    const ticket = ++state.ticket;
    dom.keySubmit.disabled = true;
    const result = await api('GET', value);
    if (ticket !== state.ticket) return;
    dom.keySubmit.disabled = false;
    if (result.status === 200 && isPlainObject(result.data)) {
      writeKey(value);
      dom.keyInput.value = '';
      await openForm(result.data, ticket);
    } else if (result.status === 401) {
      showKeyMessage(TEXT.keyWrong);
      dom.keyInput.focus();
    } else {
      showKeyMessage(result.status === 0 ? TEXT.keyOffline : TEXT.badAnswer);
    }
  }

  function showKeyMessage(message) {
    dom.keyMessage.className = 'alert';
    dom.keyMessage.setAttribute('role', 'alert');
    dom.keyMessage.textContent = message;
    dom.keyMessage.hidden = false;
  }

  function logout() {
    if (state.saving) return;
    if (state.dirty && !window.confirm(TEXT.confirmLogout)) return;
    state.ticket += 1;
    clearKey();
    resetForm();
    showKeyScreen(TEXT.loggedOut, 'info');
  }

  /* ------------------------------------------------------------------ building the form */

  function nextId() {
    state.uid += 1;
    return 'f' + state.uid;
  }

  function fieldWrap(labelText, control, isSelect) {
    const label = el('label', { class: 'field__label', for: control.id, text: labelText });
    return el('div', { class: 'field' }, label, isSelect ? el('span', { class: 'select' }, control) : control);
  }

  function makeSwitch(id, spokenLabel) {
    const input = el('input', {
      class: 'switch__input', id, type: 'checkbox', role: 'switch', 'aria-label': spokenLabel, 'data-field': 'show',
    });
    input.checked = true;
    const label = el('label', { class: 'switch', for: id },
      el('span', { class: 'switch__text', text: '청첩장에 표시' }),
      input,
      el('span', { class: 'switch__state', 'aria-hidden': 'true' }),
      el('span', { class: 'switch__track', 'aria-hidden': 'true' }));
    return { input, label };
  }

  function makeWho(id, role, name, extra) {
    const who = el('h4', { class: 'row__who', id: id + '-who' }, el('span', { class: 'row__role', text: role }));
    if (name) who.append(el('b', { class: 'row__name', text: name }));
    if (extra) who.append(el('span', { class: 'row__tag', text: '추가' }));
    return who;
  }

  function whoText(row) {
    return row.name ? row.role + ' ' + row.name : row.role;
  }

  function buildAccountRow(side, role, name, extra) {
    const id = nextId();
    const label = role || '추가 계좌';
    const spoken = WORDS[side].side + ' ' + label + (name ? ' ' + name : '');

    const bank = el('select', { class: 'input', id: id + '-bank', autocomplete: 'off', 'data-field': 'bank' });
    bank.append(el('option', { value: '', text: '선택해 주세요' }));
    for (const bankName of BANKS) bank.append(el('option', { value: bankName, text: bankName }));
    bank.append(el('option', { value: CUSTOM_BANK, text: '직접 입력' }));

    const bankCustom = el('input', {
      class: 'input', id: id + '-bankname', type: 'text', maxlength: 20, autocomplete: 'off', autocorrect: 'off',
      spellcheck: 'false', 'data-field': 'bank-custom',
    });
    const bankCustomField = fieldWrap('은행 이름', bankCustom, false);
    bankCustomField.hidden = true;

    const number = el('input', {
      class: 'input input--number', id: id + '-number', type: 'text', inputmode: 'numeric', maxlength: 40,
      autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false',
      'aria-describedby': id + '-hint', 'data-field': 'number',
    });
    const holder = el('input', {
      class: 'input', id: id + '-holder', type: 'text', maxlength: 20, autocomplete: 'off', autocorrect: 'off',
      spellcheck: 'false', 'data-field': 'holder',
    });
    const toggle = makeSwitch(id + '-show', spoken + ' 계좌를 청첩장에 표시');
    const hint = el('p', { class: 'hint', id: id + '-hint', hidden: true });
    const error = el('p', { class: 'row__error', id: id + '-error', hidden: true });

    const root = el('div', {
      class: 'row', id, role: 'group', 'aria-labelledby': id + '-who',
      'data-row': 'account', 'data-side': side, 'data-role': role,
    },
    makeWho(id, label, name, extra),
    fieldWrap('은행', bank, true),
    bankCustomField,
    fieldWrap('계좌번호', number, false),
    fieldWrap('예금주', holder, false),
    hint,
    error,
    toggle.label);
    if (extra) root.append(el('p', { class: 'row__gone', text: '계좌번호를 비우고 저장하면 이 줄은 지워집니다.' }));

    const row = {
      kind: 'account', side, role, name, extra, defaultHolder: extra ? '' : name,
      reveal: { shape: false, complete: false },
      els: { root, bank, bankCustom, bankCustomField, number, holder, show: toggle.input, hint, error },
    };

    bank.addEventListener('change', () => {
      syncCustomBank(row);
      if (bank.value === CUSTOM_BANK) bankCustom.focus();
    });
    root.addEventListener('focusout', (event) => {
      const target = event.target;
      if (target === bankCustom || target === number || target === holder) target.value = target.value.trim();
      if (target === number) row.reveal.shape = true;
      if (!root.contains(event.relatedTarget)) row.reveal.complete = true;
      renderHints(row);
    });
    const onEdit = () => {
      clearRowError(row);
      renderHints(row);
    };
    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);
    return row;
  }

  function buildContactRow(role, name, extra) {
    const id = nextId();
    const label = role || '추가 연락처';
    const phone = el('input', {
      class: 'input input--number', id: id + '-phone', type: 'tel', inputmode: 'tel', maxlength: 24,
      autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-describedby': id + '-hint', 'data-field': 'phone',
    });
    // the name normally comes from the invitation itself; ask only when it is unknown
    const nameInput = !name && !extra
      ? el('input', {
        class: 'input', id: id + '-name', type: 'text', maxlength: 20, autocomplete: 'off', autocorrect: 'off',
        spellcheck: 'false', 'data-field': 'name',
      })
      : null;
    const toggle = makeSwitch(id + '-show', label + (name ? ' ' + name : '') + ' 연락처를 청첩장에 표시');
    const hint = el('p', { class: 'hint', id: id + '-hint', hidden: true });
    const error = el('p', { class: 'row__error', id: id + '-error', hidden: true });

    const root = el('div', {
      class: 'row', id, role: 'group', 'aria-labelledby': id + '-who', 'data-row': 'contact', 'data-role': role,
    },
    makeWho(id, label, name, extra),
    nameInput ? fieldWrap('이름', nameInput, false) : null,
    fieldWrap('전화번호', phone, false),
    hint,
    error,
    toggle.label);

    const row = {
      kind: 'contact', role, name, extra, reveal: { shape: false },
      els: { root, phone, name: nameInput, show: toggle.input, hint, error },
    };
    root.addEventListener('focusout', (event) => {
      const target = event.target;
      if (target === phone || target === nameInput) target.value = target.value.trim();
      if (target === phone) row.reveal.shape = true;
      renderHints(row);
    });
    const onEdit = () => {
      clearRowError(row);
      renderHints(row);
    };
    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);
    return row;
  }

  function groupCard(titleText, latin) {
    const id = nextId();
    const title = el('h3', { class: 'group__title', id: id + '-title' }, titleText);
    if (latin) title.append(el('small', { 'aria-hidden': 'true', text: latin }));
    return el('section', { class: 'group', 'aria-labelledby': id + '-title' }, title);
  }

  function buildForm(site) {
    state.site = site;
    state.rows = { accounts: { bride: [], groom: [] }, contacts: [] };
    state.radios = [];
    state.playButtons = new Map();
    dom.accounts.replaceChildren();
    dom.contacts.replaceChildren();
    dom.tracks.replaceChildren();

    // 1) accounts: one card per side, three people each
    for (const side of site.order) {
      const person = site.people[side];
      const card = groupCard(WORDS[side].side, WORDS[side].latin);
      card.setAttribute('data-side', side);
      const rows = [buildAccountRow(side, WORDS[side].self, person.name, false)];
      for (const [field, role] of PARENTS) rows.push(buildAccountRow(side, role, person[field], false));
      for (const row of rows) card.append(row.els.root);
      const extras = el('div', { class: 'group__extras' });
      card.append(extras);
      state.rows.accounts[side] = rows;
      state.extras.accounts[side] = extras;
      dom.accounts.append(card);
    }

    // 2) contacts: the couple, then the parents folded away
    const contactCard = el('div', { class: 'group group--plain' });
    const couple = site.order.map((side) => buildContactRow(WORDS[side].self, site.people[side].name, false));
    for (const row of couple) contactCard.append(row.els.root);
    const parents = el('details', { class: 'more', id: 'parents' }, el('summary', { text: '부모님 연락처도 넣기' }));
    const parentRows = [];
    for (const side of site.order) {
      for (const [field, role] of PARENTS) {
        parentRows.push(buildContactRow(WORDS[side].self + ' ' + role, site.people[side][field], false));
      }
    }
    for (const row of parentRows) {
      row.parent = true;
      parents.append(row.els.root);
    }
    const contactExtras = el('div', { class: 'group__extras' });
    contactCard.append(parents, contactExtras);
    state.rows.contacts = couple.concat(parentRows);
    state.extras.contacts = contactExtras;
    state.parents = parents;
    dom.contacts.append(contactCard);

    // 3) music
    dom.musicSection.hidden = site.tracks.length === 0;
    for (const track of site.tracks) {
      const radio = el('input', { class: 'track__radio', type: 'radio', name: 'bgm', value: track.id });
      const pick = el('label', { class: 'track__pick' },
        radio,
        el('span', { class: 'track__mark', 'aria-hidden': 'true' }),
        el('span', { class: 'track__title', text: track.title }));
      const play = el('button', {
        class: 'track__play', type: 'button', 'aria-pressed': 'false', 'aria-label': track.title + ' 미리듣기',
        'data-track': track.id,
      });
      play.addEventListener('click', () => togglePreview(track));
      state.radios.push(radio);
      state.playButtons.set(track.id, play);
      dom.tracks.append(el('li', { class: 'track', 'data-track': track.id }, pick, play));
    }

    state.built = true;
  }

  /** Forget everything that was typed or loaded (used on logout). */
  function resetForm() {
    stopPreview();
    dom.accounts.replaceChildren();
    dom.contacts.replaceChildren();
    dom.tracks.replaceChildren();
    dom.savedAt.textContent = '';
    hideSummary();
    setNote('', '');
    state.rows = { accounts: { bride: [], groom: [] }, contacts: [] };
    state.extras = { accounts: { bride: null, groom: null }, contacts: null };
    state.radios = [];
    state.playButtons = new Map();
    state.parents = null;
    state.storedBgm = '';
    state.snapshot = '';
    state.built = false;
    setDirty(false);
  }

  /* ------------------------------------------------------------------ filling and reading */

  function syncCustomBank(row) {
    row.els.bankCustomField.hidden = row.els.bank.value !== CUSTOM_BANK;
  }

  /** "신부 아버지" and "아버지" on the bride's side are the same person. */
  function accountRoleKey(side, role) {
    const words = WORDS[side];
    let key = squash(role);
    for (const prefix of [words.side, words.self]) {
      if (key.length > prefix.length && key.startsWith(prefix)) {
        key = key.slice(prefix.length);
        break;
      }
    }
    return key;
  }

  function setAccountRow(row, item) {
    const bank = item ? item.bank : '';
    if (!bank) {
      row.els.bank.value = '';
      row.els.bankCustom.value = '';
    } else if (BANKS.includes(bank)) {
      row.els.bank.value = bank;
      row.els.bankCustom.value = '';
    } else {
      row.els.bank.value = CUSTOM_BANK;
      row.els.bankCustom.value = bank;
    }
    syncCustomBank(row);
    row.els.number.value = item ? item.number : '';
    row.els.holder.value = item && (item.holder || item.number) ? item.holder : row.defaultHolder;
    row.els.show.checked = item ? item.show !== false : true;
    row.reveal = { shape: false, complete: false };
    clearRowError(row);
    renderHints(row);
  }

  function setContactRow(row, item) {
    row.els.phone.value = item ? item.phone : '';
    if (row.els.name) row.els.name.value = item ? item.name : '';
    row.els.show.checked = item ? item.show !== false : true;
    row.reveal = { shape: false };
    clearRowError(row);
    renderHints(row);
  }

  /** Put a stored document into the form. Rows this form does not know are kept as extra rows. */
  function applyDoc(raw) {
    const doc = normaliseDoc(raw);

    for (const side of SIDES) {
      const fixed = state.rows.accounts[side].filter((row) => !row.extra);
      const pool = doc.accounts[side].slice();
      for (const row of fixed) {
        const at = pool.findIndex((item) => accountRoleKey(side, item.role) === row.role);
        setAccountRow(row, at >= 0 ? pool.splice(at, 1)[0] : null);
      }
      const extras = [];
      state.extras.accounts[side].replaceChildren();
      for (const item of pool) {
        if (!item.number && !item.bank && !item.holder) continue; // nothing in it
        const row = buildAccountRow(side, item.role, '', true);
        setAccountRow(row, item);
        state.extras.accounts[side].append(row.els.root);
        extras.push(row);
      }
      state.rows.accounts[side] = fixed.concat(extras);
    }

    const fixedContacts = state.rows.contacts.filter((row) => !row.extra);
    const contactPool = doc.contacts.slice();
    let parentFilled = false;
    for (const row of fixedContacts) {
      const at = contactPool.findIndex((item) => squash(item.role) === squash(row.role));
      const item = at >= 0 ? contactPool.splice(at, 1)[0] : null;
      setContactRow(row, item);
      if (row.parent && item && item.phone) parentFilled = true;
    }
    const extraContacts = [];
    state.extras.contacts.replaceChildren();
    for (const item of contactPool) {
      if (!item.phone) continue; // contacts without a number are never stored again
      const row = buildContactRow(item.role, item.name, true);
      setContactRow(row, item);
      state.extras.contacts.append(row.els.root);
      extraContacts.push(row);
    }
    state.rows.contacts = fixedContacts.concat(extraContacts);
    if (parentFilled) state.parents.open = true;

    state.storedBgm = doc.bgm;
    const ids = state.site.tracks.map((track) => track.id);
    const chosen = ids.includes(doc.bgm) ? doc.bgm : state.site.defaultTrack;
    for (const radio of state.radios) radio.checked = radio.value === chosen;

    showSavedAt(doc.updatedAt);
    hideSummary();
    state.snapshot = JSON.stringify(collect().payload);
    setDirty(false);
  }

  function readAccount(row) {
    const els = row.els;
    return {
      role: row.role,
      bank: els.bank.value === CUSTOM_BANK ? clean(els.bankCustom.value, 20) : els.bank.value,
      number: clean(els.number.value, 40),
      holder: clean(els.holder.value, 20),
      show: els.show.checked,
    };
  }

  function readContact(row) {
    return {
      role: row.role,
      name: row.els.name ? clean(row.els.name.value, 20) : row.name,
      phone: clean(row.els.phone.value, 24),
      show: row.els.show.checked,
    };
  }

  function currentBgm() {
    const checked = state.radios.find((radio) => radio.checked);
    return checked ? checked.value : state.storedBgm;
  }

  /** What "저장" sends, plus which form row each sent entry came from (to place server messages). */
  function collect() {
    const payload = { accounts: { bride: [], groom: [] }, contacts: [], bgm: '' };
    const sent = { accounts: { bride: [], groom: [] }, contacts: [] };
    for (const side of SIDES) {
      let entries = state.rows.accounts[side]
        .map((row) => ({ row, data: readAccount(row) }))
        .filter((entry) => !entry.row.extra || entry.data.number);
      if (entries.length > MAX_ROWS_PER_SIDE) {
        entries = entries.filter((entry) => entry.data.number || entry.data.bank); // drop blank lines first
      }
      for (const entry of entries) {
        payload.accounts[side].push(entry.data);
        sent.accounts[side].push(entry.row);
      }
    }
    for (const row of state.rows.contacts) {
      const data = readContact(row);
      if (!data.phone) continue;
      payload.contacts.push(data);
      sent.contacts.push(row);
    }
    payload.bgm = currentBgm();
    return { payload, sent };
  }

  /* ------------------------------------------------------------------ hints and messages */

  function hintsFor(row) {
    const hints = [];
    if (row.kind === 'account') {
      const data = readAccount(row);
      if (!data.number) return hints;
      if (row.reveal.shape) {
        if (NOT_ACCOUNT_CHARS.test(data.number.normalize('NFKC'))) hints.push(TEXT.hintOtherChars);
        if (digitCount(data.number) < 7) hints.push(TEXT.hintShortNumber);
      }
      if (row.reveal.complete) {
        if (!data.bank) hints.push(TEXT.hintBank);
        if (!data.holder) hints.push(TEXT.hintHolder);
      }
    } else {
      const phone = clean(row.els.phone.value, 24);
      if (!phone || !row.reveal.shape) return hints;
      if (NOT_PHONE_CHARS.test(phone.normalize('NFKC'))) hints.push(TEXT.hintPhoneChars);
      if (digitCount(phone) < 8) hints.push(TEXT.hintShortPhone);
    }
    return hints;
  }

  function renderHints(row) {
    const hints = row.els.error.hidden ? hintsFor(row) : []; // the server's message replaces the gentle hint
    row.els.hint.replaceChildren(...hints.map((line) => el('span', { text: line })));
    row.els.hint.hidden = hints.length === 0;
  }

  function revealAllHints() {
    for (const row of allRows()) {
      row.reveal.shape = true;
      if (row.kind === 'account') row.reveal.complete = true;
      renderHints(row);
    }
  }

  function allRows() {
    return state.rows.accounts.bride.concat(state.rows.accounts.groom, state.rows.contacts);
  }

  function clearRowError(row) {
    if (row.els.error.hidden) return;
    row.els.error.replaceChildren();
    row.els.error.hidden = true;
    for (const control of Object.values(row.els)) {
      if (control && control.removeAttribute && control.hasAttribute('aria-invalid')) control.removeAttribute('aria-invalid');
    }
  }

  function addRowError(row, message) {
    row.els.error.append(el('span', { text: message }));
    row.els.error.hidden = false;
    const control = controlFor(row, message);
    if (control) control.setAttribute('aria-invalid', 'true');
    renderHints(row);
  }

  /** Which field a server message is about (falls back to the number field). */
  function controlFor(row, message) {
    if (row.kind === 'contact') return row.els.phone;
    if (message.includes('은행')) return row.els.bank.value === CUSTOM_BANK ? row.els.bankCustom : row.els.bank;
    if (message.includes('예금주')) return row.els.holder;
    return row.els.number;
  }

  function hideSummary() {
    dom.summary.hidden = true;
    dom.summaryText.textContent = '';
    dom.summaryList.replaceChildren();
    for (const row of allRows()) clearRowError(row);
  }

  /** The server names rows by position ("신부측 2번째 계좌: ..."); find the row we sent there. */
  function locate(detail, sent) {
    let match = /^(신부측|신랑측) (\d+)번째 계좌: (.+)$/.exec(detail);
    if (match) {
      const side = match[1] === WORDS.bride.side ? 'bride' : 'groom';
      const row = sent.accounts[side][Number(match[2]) - 1];
      return row ? { row, message: match[3] } : null;
    }
    match = /^(\d+)번째 연락처: (.+)$/.exec(detail);
    if (match) {
      const row = sent.contacts[Number(match[1]) - 1];
      return row ? { row, message: match[2] } : null;
    }
    return null;
  }

  function goToRow(row, message) {
    if (row.parent && state.parents) state.parents.open = true;
    const control = controlFor(row, message);
    row.els.root.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    control.focus({ preventScroll: true });
  }

  function showValidation(data, sent) {
    hideSummary();
    const details = isPlainObject(data) && Array.isArray(data.details)
      ? data.details.filter((line) => typeof line === 'string' && line).slice(0, 30)
      : [];
    dom.summaryText.textContent = (isPlainObject(data) && clean(data.error, 200)) || TEXT.checkAgain;
    for (const detail of details) {
      const found = locate(detail, sent);
      if (found) {
        addRowError(found.row, found.message);
        if (found.row.parent && state.parents) state.parents.open = true;
        const jump = el('button', { class: 'summary__jump', type: 'button' },
          el('b', { text: detail }),
          el('small', { text: whoText(found.row) + ' 줄로 가기' }));
        jump.addEventListener('click', () => goToRow(found.row, found.message));
        dom.summaryList.append(el('li', null, jump));
      } else {
        dom.summaryList.append(el('li', null, el('span', { class: 'summary__plain', text: detail })));
      }
    }
    dom.summary.hidden = false;
    setNote('invalid', TEXT.saveInvalid);
    dom.summary.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    dom.summary.focus({ preventScroll: true });
  }

  function showSavedAt(iso) {
    const label = iso ? formatTime(iso, true) : '';
    dom.savedAt.replaceChildren();
    if (label) {
      dom.savedAt.append(el('span', null, '마지막 저장 ', el('time', { datetime: iso, text: label })));
    } else {
      dom.savedAt.append(el('span', { text: TEXT.neverSaved }));
    }
  }

  /**
   * The line above the save button.
   * kind: '' (nothing), 'dirty', 'invalid' (the server refused the content), 'failed' (try again) or 'success'.
   */
  function setNote(kind, message, iso) {
    state.note = kind;
    const tone = kind === 'invalid' || kind === 'failed' ? 'error' : kind;
    dom.savebar.className = tone ? 'savebar is-' + tone : 'savebar';
    dom.saveMsg.replaceChildren();
    if (message) dom.saveMsg.append(el('span', { text: message }));
    if (kind === 'success' && iso) {
      const label = formatTime(iso, false);
      if (label) dom.saveMsg.append(' ', el('time', { datetime: iso, text: label }));
    }
    dom.saveMsg.hidden = !kind;
    dom.viewLink.hidden = kind !== 'success';
    dom.save.textContent = kind === 'failed' ? '다시 저장' : '저장';
  }

  /* ------------------------------------------------------------------ unsaved changes */

  function warnBeforeLeaving(event) {
    event.preventDefault();
    event.returnValue = '';
  }

  function setDirty(dirty) {
    if (dirty === state.dirty) return;
    state.dirty = dirty;
    if (dirty) window.addEventListener('beforeunload', warnBeforeLeaving);
    else window.removeEventListener('beforeunload', warnBeforeLeaving);
  }

  function refreshDirty() {
    if (!state.built || state.saving) return;
    const dirty = JSON.stringify(collect().payload) !== state.snapshot;
    setDirty(dirty);
    if (dirty && (state.note === '' || state.note === 'success')) setNote('dirty', TEXT.dirty);
    else if (!dirty && state.note === 'dirty') setNote('', '');
  }

  /* ------------------------------------------------------------------ saving */

  function setSaving(saving) {
    state.saving = saving;
    dom.save.disabled = saving;
    dom.fields.disabled = saving;
    if (saving) {
      dom.save.setAttribute('aria-busy', 'true');
      dom.save.textContent = '저장하는 중…';
    } else {
      dom.save.removeAttribute('aria-busy');
      dom.save.textContent = '저장';
    }
  }

  async function save() {
    if (state.saving || !state.built) return; // one request at a time
    const key = readKey();
    if (!key) {
      showKeyScreen(TEXT.keyExpired);
      return;
    }
    stopPreview();
    hideSummary();
    revealAllHints();
    const { payload, sent } = collect();
    setSaving(true);
    const ticket = state.ticket;
    const result = await api('PUT', key, payload);
    setSaving(false);
    if (ticket !== state.ticket) return;

    if (result.status === 200 && isPlainObject(result.data)) {
      applyDoc(result.data);
      setNote('success', TEXT.saved, typeof result.data.updatedAt === 'string' ? result.data.updatedAt : '');
      return;
    }
    if (result.status === 401) {
      clearKey();
      setNote('dirty', TEXT.dirty);
      showKeyScreen(TEXT.keyExpired);
      return;
    }
    if (result.status === 422) {
      showValidation(result.data, sent);
      return;
    }
    const fromServer = isPlainObject(result.data) ? clean(result.data.error, 200) : '';
    setNote('failed', result.status === 0 ? TEXT.saveOffline : fromServer || TEXT.saveFailed);
  }

  /* ------------------------------------------------------------------ music preview */

  function markPlaying(id) {
    state.playing = id;
    for (const [trackId, button] of state.playButtons) {
      const on = trackId === id;
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      const title = button.getAttribute('aria-label').replace(/ (미리듣기|미리듣기 멈춤)$/, '');
      button.setAttribute('aria-label', title + (on ? ' 미리듣기 멈춤' : ' 미리듣기'));
    }
  }

  function stopPreview() {
    const audio = dom.audio;
    if (!audio) return;
    if (!audio.paused) audio.pause();
    if (audio.hasAttribute('src')) {
      audio.removeAttribute('src');
      audio.load(); // let go of the download
    }
    if (state.playing) markPlaying('');
  }

  function previewFailed(id) {
    if (state.playing !== id) return;
    stopPreview();
    dom.musicNote.textContent = TEXT.previewFailed;
    dom.musicNote.hidden = false;
  }

  function togglePreview(track) {
    dom.musicNote.hidden = true;
    if (state.playing === track.id) {
      stopPreview();
      return;
    }
    stopPreview();
    markPlaying(track.id);
    if (!track.src) {
      previewFailed(track.id);
      return;
    }
    dom.audio.src = track.src;
    const playing = dom.audio.play();
    if (playing && typeof playing.catch === 'function') playing.catch(() => previewFailed(track.id));
  }

  /* ------------------------------------------------------------------ wiring */

  function bind() {
    dom.keyForm.addEventListener('submit', submitKey);
    dom.retry.addEventListener('click', () => enter());
    dom.offlineRekey.addEventListener('click', () => {
      state.ticket += 1;
      clearKey();
      showKeyScreen('');
    });
    dom.logout.addEventListener('click', logout);
    dom.save.addEventListener('click', save);

    const form = dom.views.form;
    form.addEventListener('submit', (event) => event.preventDefault()); // saving happens only through the button
    form.addEventListener('input', refreshDirty);
    form.addEventListener('change', refreshDirty);

    dom.audio.addEventListener('ended', stopPreview);
    dom.audio.addEventListener('error', () => {
      if (state.playing) previewFailed(state.playing);
    });
    window.addEventListener('pagehide', stopPreview);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopPreview();
    });

    // the link was opened again in this same tab
    window.addEventListener('hashchange', () => {
      const fragment = takeKeyFromFragment();
      if (!fragment.present) return;
      if (fragment.valid && state.view !== 'form') enter();
      else if (!fragment.valid && state.view === 'key') showKeyMessage(TEXT.keyBroken);
    });
  }

  function start() {
    bind();
    const fragment = takeKeyFromFragment();
    state.sitePromise = loadSite();
    if (fragment.present && !fragment.valid && !readKey()) {
      showKeyScreen(TEXT.keyBroken);
      return;
    }
    enter();
  }

  start();
})();
