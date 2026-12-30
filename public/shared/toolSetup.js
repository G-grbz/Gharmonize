// Tool setup window: shows live what happens with FFmpeg, MKVToolNix, yt-dlp and
// Deno, can be sent to the background as a small widget, and explains what to
// do on a computer without internet access. Used by the classic and YTLive UI.

const TOOLS = [
  { key: 'ffmpeg', name: 'FFmpeg / FFprobe', url: 'https://github.com/BtbN/FFmpeg-Builds/releases/latest' },
  { key: 'mkvmerge', name: 'MKVToolNix', url: 'https://mkvtoolnix.download/downloads.html' },
  { key: 'ytdlp', name: 'yt-dlp', url: 'https://github.com/yt-dlp/yt-dlp/releases/latest' },
  { key: 'deno', name: 'Deno', url: 'https://github.com/denoland/deno/releases/latest' }
];
const PROGRAMS = ['ffmpeg', 'ffprobe', 'mkvmerge', 'mkvpropedit', 'yt-dlp', 'deno'];
const WORKING = new Set(['checking', 'downloading', 'extracting', 'verifying']);
const ACTIVE_POLL_MS = 600;
// A start where everything is installed only checks for updates; the widget is
// shown only when that takes noticeably long.
const QUIET_CHECK_MS = 1500;
const DONE_WINDOW_MS = 8000;
const DONE_WIDGET_MS = 3000;

// Remembers for this session what the user sent to the background, so a page
// reload does not open the window again.
const BACKGROUND_KEY = 'gharmonize_tools_background';

const tr = (key, vars) => window.i18n?.t?.(key, vars) ?? key;
const language = () => window.i18n?.lang || document.documentElement.lang || 'en';
const formatPercent = (percent) => new Intl.NumberFormat(language(), { style: 'percent' }).format(percent / 100);
const readBackground = () => { try { return sessionStorage.getItem(BACKGROUND_KEY); } catch { return null; } };
const writeBackground = (value) => { try { value ? sessionStorage.setItem(BACKGROUND_KEY, value) : sessionStorage.removeItem(BACKGROUND_KEY); } catch {} };

export function formatBytes(bytes, lang = 'en') {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  const mb = value / (1024 * 1024);
  const digits = mb >= 100 ? 0 : 1;
  return `${mb.toLocaleString(lang, { minimumFractionDigits: digits, maximumFractionDigits: digits })} MB`;
}

// Finished share of one tool: the download is most of the visible time.
export function toolShare(tool) {
  if (!tool) return 0;
  switch (tool.status) {
    case 'downloading': return tool.total ? 0.8 * Math.min(1, tool.downloaded / tool.total) : 0.05;
    case 'extracting': return 0.85;
    case 'verifying': return 0.95;
    case 'ready': case 'skipped': case 'error': return 1;
    default: return 0;
  }
}

export function overallPercent(status) {
  const total = TOOLS.reduce((sum, { key }) => sum + toolShare(status?.tools?.[key]), 0);
  return Math.floor((total / TOOLS.length) * 100);
}

// What to show for a status: 'none' | 'progress' | 'done' | 'problem'.
export function describePhase(status, { hadMissing = false } = {}) {
  if (!status) return 'none';
  if (status.active) return 'progress';
  if (status.missing?.length) return 'problem';
  return hadMissing ? 'done' : 'none';
}

function el(tag, { class: className, text, ...attrs } = {}, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attrs)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value === true) node.setAttribute(name, '');
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(name, value);
  }
  node.append(...children.filter(Boolean));
  return node;
}

class ToolSetup {
  constructor() {
    this.status = null;
    this.mode = 'hidden'; // hidden | window | widget
    this.phase = 'none';
    this.hadMissing = false;
    this.requested = false; // opened by the user from Settings
    this.openSettings = null;
    this.pollTimer = null;
    this.hideTimer = null;
    this.firstActiveAt = 0;
    this.retryError = '';
    this.readyPromise = new Promise((resolve) => { this.resolveReady = resolve; });
    this.root = null;
  }

  // Starts watching. Resolves when the first check of the tools has ended,
  // also when some of them are missing.
  start() {
    if (!this.root) {
      this.build();
      window.addEventListener('gharmonize:binaries-refresh-started', () => this.poll());
      window.addEventListener('gharmonize:tools-window', () => this.showWindow({ requested: true }));
      document.addEventListener('i18n:applied', () => this.render());
      this.watchRefusedRequests();
      this.poll();
    }
    return this.readyPromise;
  }

  // Someone started something that needs the tools: explain why it did not work.
  watchRefusedRequests() {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      const method = String(init?.method || input?.method || 'GET').toUpperCase();
      if (response.status === 503 && method !== 'GET') {
        response.clone().json().then((body) => {
          if (body?.error?.code === 'TOOLS_NOT_READY') { this.poll(); this.showWindow(); }
        }).catch(() => {});
      }
      return response;
    };
  }

  async poll() {
    clearTimeout(this.pollTimer);
    const run = this.pollRun = (this.pollRun || 0) + 1;
    let next = 0;
    try {
      const response = await fetch('/api/binaries/status', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const status = await response.json();
      if (run !== this.pollRun) return;
      this.accept(status);
      if (status.active) next = ACTIVE_POLL_MS;
    } catch (error) {
      if (run !== this.pollRun) return;
      console.warn('Tool status could not be read:', error);
      next = 2000;
    }
    if (next) this.pollTimer = setTimeout(() => this.poll(), next);
  }

  accept(status) {
    const wasActive = Boolean(this.status?.active);
    const wasMissing = this.phase === 'problem';
    this.status = status;
    if (status.missing.length) this.hadMissing = true;
    if (status.active) {
      if (!wasActive) { this.firstActiveAt = Date.now(); this.hadMissing = wasMissing || status.missing.length > 0; }
      this.retryError = '';
      // Settings can refresh tools that are all installed; that stays small.
      const wantsWindow = status.missing.length > 0 && this.mode === 'hidden' && !wasActive;
      if (wantsWindow) this.setMode(readBackground() === 'progress' ? 'widget' : 'window');
      else if (this.mode === 'hidden' && Date.now() - this.firstActiveAt >= QUIET_CHECK_MS) this.setMode('widget');
    }
    const before = this.phase;
    this.phase = describePhase(status, { hadMissing: this.hadMissing });
    if (this.phase !== before) this.enterPhase();
    this.render();
    if (!status.active) {
      this.resolveReady(status);
      // Files copied by hand can complete the tools without a run seen here.
      if (wasActive || (wasMissing && !status.missing.length)) window.dispatchEvent(new CustomEvent('gharmonize:tools-ready', { detail: { missing: status.missing } }));
    }
  }

  backgroundState() {
    if (this.phase === 'progress') return 'progress';
    return this.phase === 'problem' ? `problem:${this.status.missing.join()}` : '';
  }

  enterPhase() {
    clearTimeout(this.hideTimer);
    if (this.phase === 'problem') {
      // Opens by itself once; "continue without" leaves the widget behind.
      if (this.mode !== 'window') this.setMode(readBackground() === this.backgroundState() ? 'widget' : 'window');
    } else if (this.phase === 'done') {
      this.scheduleHide(this.mode === 'window' ? DONE_WINDOW_MS : DONE_WIDGET_MS);
    } else if (this.phase === 'none' && !this.requested) {
      this.setMode('hidden');
    }
  }

  scheduleHide(delay) {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (this.phase !== 'done') return;
      // Do not take the list away while it is being read.
      if (this.mode === 'window' && this.card.matches(':hover')) return this.scheduleHide(2000);
      this.close();
    }, delay);
  }

  close() {
    clearTimeout(this.hideTimer);
    this.requested = false;
    this.hadMissing = false;
    this.setMode('hidden');
  }

  minimize() {
    this.requested = false;
    writeBackground(this.backgroundState());
    this.setMode(this.phase === 'progress' || this.phase === 'problem' ? 'widget' : 'hidden');
  }

  showWindow({ requested = false } = {}) {
    if (requested) this.requested = true;
    writeBackground('');
    this.setMode('window');
    this.render();
    if (requested && !this.status?.active) this.poll();
  }

  setMode(mode) {
    if (this.mode === mode) return;
    const focusInside = this.root.contains(document.activeElement);
    this.mode = mode;
    this.overlay.hidden = mode !== 'window';
    this.widget.hidden = mode !== 'widget';
    if (mode === 'window') {
      this.returnFocus = document.activeElement;
      this.card.focus({ preventScroll: true });
    } else if (focusInside) {
      if (mode === 'widget') this.widget.focus({ preventScroll: true });
      else this.returnFocus?.focus?.({ preventScroll: true });
    }
  }

  async retry() {
    this.retryButton.disabled = true;
    this.retryError = '';
    try {
      const response = await fetch('/api/binaries/retry', { method: 'POST' });
      if (response.status === 429) this.retryError = tr('tools.retryLimited');
      else if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      this.retryError = `${tr('tools.retryFailed')} (${error.message})`;
    } finally {
      this.retryButton.disabled = false;
    }
    this.render();
    if (!this.retryError) this.poll();
  }

  async openFolder() {
    const result = await window.electronAPI?.openToolsFolder?.().catch((error) => ({ success: false, error: error.message }));
    if (result && !result.success) { this.retryError = result.error || ''; this.render(); }
  }

  build() {
    this.title = el('h2', { class: 'tool-setup__title', id: 'toolSetupTitle' });
    this.minimizeButton = el('button', { type: 'button', class: 'tool-setup__icon-btn', onclick: () => this.minimize() });
    this.lead = el('p', { class: 'tool-setup__lead' });
    this.bar = el('div', { class: 'tool-setup__bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-labelledby': 'toolSetupTitle' }, el('span'));
    this.list = el('ul', { class: 'tool-setup__list' });
    this.rows = new Map(TOOLS.map((tool) => {
      const row = {
        name: el('b', { class: 'tool-setup__name', text: tool.name }),
        state: el('span', { class: 'tool-setup__state' }),
        bar: el('div', { class: 'tool-setup__bar tool-setup__bar--thin' }, el('span')),
        detail: el('div', { class: 'tool-setup__detail' })
      };
      row.node = el('li', { class: 'tool-setup__row' },
        el('span', { class: 'tool-setup__mark', 'aria-hidden': 'true' }),
        el('div', { class: 'tool-setup__main' }, el('div', { class: 'tool-setup__line' }, row.name, row.state), row.bar, row.detail));
      this.list.append(row.node);
      return [tool.key, row];
    }));
    this.folder = el('p', { class: 'tool-setup__folder' });
    this.help = el('details', { class: 'tool-setup__help' });
    this.error = el('p', { class: 'tool-setup__error', role: 'alert', hidden: true });
    this.pathsButton = el('button', { type: 'button', class: 'tool-setup__btn', onclick: () => { this.minimize(); this.openSettings?.(); } });
    this.retryButton = el('button', { type: 'button', class: 'tool-setup__btn tool-setup__btn--primary', onclick: () => this.retry() });
    this.mainButton = el('button', { type: 'button', class: 'tool-setup__btn', onclick: () => this.minimize() });
    this.card = el('div', { class: 'tool-setup__card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'toolSetupTitle', tabindex: '-1' },
      el('header', { class: 'tool-setup__head' }, this.title, this.minimizeButton),
      el('div', { class: 'tool-setup__body' }, this.lead, this.bar, this.list, this.folder, this.help, this.error),
      el('footer', { class: 'tool-setup__foot' }, this.pathsButton, this.retryButton, this.mainButton));
    this.overlay = el('div', { class: 'tool-setup', hidden: true }, this.card);
    this.overlay.addEventListener('keydown', (event) => this.onKeydown(event));

    this.widgetText = el('span', { class: 'tool-widget__text' });
    this.widgetSub = el('span', { class: 'tool-widget__sub' });
    this.widget = el('button', { type: 'button', class: 'tool-widget', hidden: true, onclick: () => this.showWindow({ requested: true }) },
      el('span', { class: 'tool-widget__ring', 'aria-hidden': 'true' }),
      el('span', { class: 'tool-widget__lines' }, this.widgetText, this.widgetSub));

    this.live = el('div', { class: 'tool-setup__live', role: 'status', 'aria-live': 'polite' });
    this.root = el('div', { id: 'toolSetup' }, this.overlay, this.widget, this.live);
    document.body.append(this.root);
  }

  onKeydown(event) {
    if (event.key === 'Escape') { event.stopPropagation(); this.minimize(); return; }
    if (event.key !== 'Tab') return;
    const items = [...this.card.querySelectorAll('button, a[href], summary')].filter((node) => node.offsetParent && !node.disabled);
    const first = items[0];
    const last = items.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement === this.card)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }

  // "Downloading · 84.2 MB / 196 MB · 33.7 MB/s"
  stateText(tool) {
    if (!tool.available && this.status.active && tool.status === 'idle') return tr('tools.state.waiting');
    if (tool.status === 'downloading') {
      const parts = [tr(tool.attempt > 1 ? 'tools.state.retrying' : 'tools.state.downloading')];
      if (tool.total) parts.push(`${formatBytes(tool.downloaded, language())} / ${formatBytes(tool.total, language())}`);
      if (tool.speed) parts.push(`${formatBytes(tool.speed, language())}/s`);
      return parts.join(' · ');
    }
    if (WORKING.has(tool.status)) return tr(`tools.state.${tool.status}`);
    if (!tool.available) return tr('tools.state.missing');
    if (tool.installed) return `${tr('tools.state.installed')} · ${formatBytes(tool.downloaded, language())}`;
    return tr('tools.state.ready');
  }

  detailNodes(tool) {
    if (tool.available && !WORKING.has(tool.status)) {
      const nodes = tool.files.map((file) => el('code', { class: 'tool-setup__path', text: file.path, title: file.path }));
      if (tool.source === 'configured') nodes.push(el('span', { text: tr('tools.source.configured') }));
      return nodes;
    }
    if (tool.status === 'error' || (!this.status.active && !tool.available)) {
      const kind = ['network', 'space', 'blocked', 'corrupt', 'path'].includes(tool.errorKind) ? tool.errorKind
        : !this.status.webEnabled ? 'disabled' : tool.status === 'error' ? 'other' : 'unsupported';
      return [
        el('span', { class: 'tool-setup__reason', text: tr(`tools.error.${kind}`) }),
        tool.status === 'error' && kind !== 'path' ? el('code', { class: 'tool-setup__path', text: tool.message }) : null
      ].filter(Boolean);
    }
    return [];
  }

  renderHelp() {
    const show = this.phase === 'problem' || this.phase === 'progress';
    this.help.hidden = !show;
    if (!show) return;
    const lang = `${this.phase}|${tr('tools.help.title')}|${this.status.folder}|${this.status.webEnabled}`;
    if (this.helpKey === lang) return; // keep it open and focusable between polls
    this.helpKey = lang;
    const suffix = /^[a-z]:|^\\\\/i.test(this.status.folder || '') ? '.exe' : '';
    const links = el('p', { class: 'tool-setup__links' }, ...TOOLS.map((tool) => el('a', { href: tool.url, target: '_blank', rel: 'noopener noreferrer', text: tool.name })));
    const byFolder = this.status.webEnabled ? [
      el('h3', { text: tr('tools.help.folderTitle') }),
      el('ol', {},
        el('li', {}, tr('tools.help.step1'), links),
        el('li', {}, tr('tools.help.step2'),
          el('code', { class: 'tool-setup__path', text: this.status.folder }),
          el('span', { class: 'tool-setup__files', text: PROGRAMS.map((name) => name + suffix).join(', ') }),
          window.electronAPI?.openToolsFolder ? el('button', { type: 'button', class: 'tool-setup__btn', text: tr('tools.openFolder'), onclick: () => this.openFolder() }) : null),
        el('li', { text: tr('tools.help.step3') }))
    ] : [links];
    this.help.replaceChildren(
      el('summary', { text: tr('tools.help.title') }),
      ...byFolder,
      el('h3', { text: tr('tools.help.pathsTitle') }),
      el('p', { text: tr('tools.help.paths') }));
    if (this.phase === 'problem') this.help.open = true;
  }

  render() {
    const status = this.status;
    if (!status || !this.root) return;
    const { phase } = this;
    const percent = overallPercent(status);
    const missingNames = TOOLS.filter(({ key }) => status.missing.includes(key)).map(({ name }) => name).join(', ');
    this.root.dataset.phase = phase;

    const titleKey = phase === 'problem' ? 'problem' : phase === 'progress' ? (this.hadMissing ? 'progress' : 'checking') : 'done';
    this.title.textContent = tr(`tools.title.${titleKey}`);
    this.lead.textContent = tr(`tools.lead.${titleKey}`, { tools: missingNames });
    this.setBar(this.bar, phase === 'progress' ? percent : 100);
    this.bar.setAttribute('aria-valuenow', String(phase === 'progress' ? percent : 100));

    for (const { key } of TOOLS) {
      const tool = status.tools[key];
      const row = this.rows.get(key);
      const working = WORKING.has(tool.status) && status.active;
      row.node.dataset.state = working ? 'working' : tool.available ? 'ok' : (status.active && tool.status === 'idle') ? 'waiting' : 'missing';
      row.state.textContent = this.stateText(tool);
      row.bar.hidden = tool.status !== 'downloading' || !tool.total;
      if (!row.bar.hidden) this.setBar(row.bar, (tool.downloaded / tool.total) * 100);
      // Rebuilt only on change, so a path can be selected and copied.
      const detailKey = JSON.stringify([tool.status, tool.available, tool.message, tool.files, tr('tools.source.configured')]);
      if (row.detailKey !== detailKey) { row.detailKey = detailKey; row.detail.replaceChildren(...this.detailNodes(tool)); }
    }

    this.folder.hidden = !status.webEnabled;
    const folderKey = `${tr('tools.folder')}|${status.folder}`;
    if (this.folderKey !== folderKey) {
      this.folderKey = folderKey;
      this.folder.replaceChildren(`${tr('tools.folder')} `, el('code', { class: 'tool-setup__path', text: status.folder }));
    }
    this.renderHelp();
    this.error.hidden = !this.retryError;
    this.error.textContent = this.retryError;

    this.minimizeButton.textContent = phase === 'progress' || phase === 'problem' ? '–' : '✕';
    const minimizeLabel = phase === 'progress' ? tr('tools.background') : phase === 'problem' ? tr('tools.continue') : tr('tools.close');
    this.minimizeButton.title = minimizeLabel;
    this.minimizeButton.setAttribute('aria-label', minimizeLabel);
    this.mainButton.textContent = minimizeLabel;
    this.retryButton.textContent = tr('tools.retry');
    this.retryButton.hidden = phase !== 'problem';
    this.pathsButton.textContent = tr('tools.enterPaths');
    this.pathsButton.hidden = phase !== 'problem' || !this.openSettings;

    const current = TOOLS.find(({ key }) => key === status.currentTool);
    const main = phase === 'problem' ? tr('tools.widget.problem')
      : phase === 'progress' ? (current ? `${current.name} · ${formatPercent(percent)}` : tr('tools.title.checking'))
        : tr('tools.widget.done');
    this.widgetText.textContent = main;
    this.widgetSub.textContent = phase === 'problem' ? missingNames : phase === 'progress' && current ? this.stateText(status.tools[current.key]) : '';
    this.widget.style.setProperty('--tool-progress', String(phase === 'progress' ? percent : 100));
    this.widget.setAttribute('aria-label', `${main}. ${tr('tools.widget.open')}`);
    this.widget.title = tr('tools.widget.open');

    // Screen readers hear each step once, not every changed number.
    const spoken = this.mode === 'hidden' ? '' : current && phase === 'progress'
      ? `${current.name}: ${tr(`tools.state.${status.tools[current.key].status}`)}`
      : phase === 'progress' ? '' : `${this.title.textContent}. ${this.lead.textContent}`;
    if (spoken && this.live.textContent !== spoken) this.live.textContent = spoken;
  }

  setBar(bar, percent) {
    bar.firstElementChild.style.width = `${Math.max(0, Math.min(100, percent)).toFixed(1)}%`;
  }
}

export const toolSetup = new ToolSetup();
