import { modalManager } from './ModalManager.js';

export class SettingsManager {
    // Initializes class state and defaults for the browser UI layer.
    constructor() {
        this.tokenKey = "gharmonize_admin_token";
        this.modal = null;
        this.isInitialized = false;
        this.loginOnly = false;
    }

    // Initializes startup state for the browser UI layer.
    async initialize() {
        if (this.isInitialized) return;

        this.createModal();
        this.setupEventListeners();
        this.isInitialized = true;
    }

    // Creates modal for the browser UI layer.
    createModal() {
        if (document.getElementById('settingsModal')) return;

        const modal = document.createElement('div');
        modal.id = 'settingsModal';
        modal.className = 'gh-settings';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.35);display:none;align-items:center;justify-content:center;z-index:20;';
        modal.innerHTML = this.getModalHTML();
        this.organizeLayout(modal);
        this.protectEnvironmentInputsFromAutofill(modal);
        document.body.appendChild(modal);
        if (window.i18n?.apply) window.i18n.apply(modal);
        this.modal = modal;
    }

    // Groups the settings into side tabs. The fields stay in the markup below
    // (their ids drive load/save); this only moves each one into its section
    // and builds the side navigation.
    organizeLayout(root) {
        const bar = root.querySelector('.settings-tabs__bar');
        const panels = root.querySelector('.settings-tabs__panels');
        if (!bar || !panels) return;
        const icon = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
        const ICONS = {
            general: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
            access: '<path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z"/><path d="M9.5 12l2 2 3.5-4"/>',
            player: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="5" height="7" rx="1.5"/><rect x="16" y="14" width="5" height="7" rx="1.5"/>',
            spotify: '<circle cx="12" cy="12" r="9"/><path d="M7.5 9.5c3-1 6.5-.7 9 .8M8 12.6c2.5-.7 5.3-.4 7.4.8M8.6 15.4c2-.5 4-.3 5.6.6"/>',
            youtube: '<rect x="3" y="6" width="18" height="12" rx="3.5"/><path d="M10.5 9.5l4 2.5-4 2.5z"/>',
            cookies: '<path d="M20.5 12.5A8.5 8.5 0 1 1 11.5 3.5a3 3 0 0 0 3.5 3.5 3 3 0 0 0 3.5 3.5 2.5 2.5 0 0 0 2 2z"/><circle cx="9" cy="10" r=".8"/><circle cx="14.5" cy="14.5" r=".8"/><circle cx="9.5" cy="15.5" r=".8"/>',
            titles: '<path d="M5 6h14M12 6v12M8.5 18h7"/>',
            advanced: '<path d="M14.5 6.5a4 4 0 0 0-5.3 5.3L3.5 17.5l3 3 5.7-5.7a4 4 0 0 0 5.3-5.3l-2.6 2.6-2.4-.6-.6-2.4z"/>',
            widget: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2 2M14 9l2 2"/>',
            updates: '<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>',
            password: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'
        };
        const SECTIONS = [
            { id: 'tab-general', icon: 'general', label: 'settings.nav.general', fields: ['f_FRONTEND_UI', 'f_UPLOAD_MAX_BYTES', 'f_YOUTUBE_QUICK_ADD_LIMIT', 'f_YTLIVE_MUSIC_TITLE', 'f_YTLIVE_MUSIC_SUBTITLE', 'f_MEDIA_COMMENT', 'f_TRACK_EXTRACTOR_SHELL_INTEGRATION', 'f_PREVIEW_MAX_ENTRIES', 'f_GHARMONIZE_UPDATE_CHECK'] },
            { id: 'tab-access', icon: 'access', label: 'settings.access.title', fields: ['f_GHARMONIZE_HOST', 'f_GHARMONIZE_ACCESS_MODE', 'f_GHARMONIZE_TEMP_ACCESS_ENABLED', 'f_TRUST_PROXY'] },
            { id: 'tab-player', icon: 'player', label: 'settings.player.title', fields: ['f_GHARMONIZE_PLAYER_ENABLED', 'f_PLAYER_REMOTE_ALLOW', 'f_GHARMONIZE_PLAYER_LISTEN'] },
            { id: 'tab-spotify', icon: 'spotify', label: 'settings.tabs.spotify' },
            { id: 'tab-youtube', icon: 'youtube', label: 'settings.tabs.youtube', fields: ['f_YT_SEARCH_RESULTS', 'f_YOUTUBE_HOURLY_BUDGET', 'f_YT_DEFAULT_REGION', 'f_YT_LANG'] },
            { id: 'tab-cookies', icon: 'cookies', label: 'settings.nav.cookies', note: 'settings.cookies.note', fields: ['f_YTDLP_COOKIES_FROM_BROWSER', 'f_YTDLP_COOKIES', 'f_YT_UI_FORCE_COOKIES', 'f_YT_STRIP_COOKIES', 'f_YTM_AUTH_USER'] },
            { id: 'tab-titles', icon: 'titles', label: 'settings.nav.titles', fields: ['f_FILENAME_TEMPLATE', 'f_FILENAME_TEMPLATE_VIDEO', 'f_APPLE_TAG_FALLBACK', 'f_RETAG_ONLINE_METADATA', 'f_TITLE_CLEAN_PIPE', 'f_CLEAN_SUFFIXES', 'f_CLEAN_PHRASES', 'f_CLEAN_PARENS'] },
            { id: 'tab-advanced', icon: 'advanced', label: 'settings.nav.advanced', fields: ['f_GHARMONIZE_WEB_BINARIES', 'f_FFMPEG_BIN', 'f_MKVMERGE_BIN', 'f_YTDLP_BIN', 'f_DENO_BIN', 'f_GHARMONIZE_FFMPEG_CHANNEL', 'f_YTDLP_AUDIO_LIMIT_RATE', 'f_YTDLP_FRAGMENT_CONCURRENCY', 'f_YTDLP_UA', 'f_YTDLP_EXTRA', 'f_YT_ACCEPT_LANGUAGE', 'f_YT_FORCE_IPV4', 'f_YT_403_WORKAROUNDS', 'f_YT_SEARCH_TIMEOUT_MS', 'f_YT_SEARCH_STAGGER_MS', 'f_AUTOMIX_ALL_TIMEOUT_MS', 'f_AUTOMIX_PAGE_TIMEOUT_MS', 'f_PLAYLIST_ALL_TIMEOUT_MS', 'f_PLAYLIST_PAGE_TIMEOUT_MS', 'f_PLAYLIST_META_TIMEOUT_MS', 'f_PLAYLIST_META_FALLBACK_TIMEOUT_MS'] },
            { id: 'tab-widget', icon: 'widget', label: 'settings.tabs.widgetKey' },
            { id: 'tab-updates', icon: 'updates', label: 'settings.tabs.updates' },
            { id: 'tab-password', icon: 'password', label: 'settings.tabs.password' }
        ];

        const groupOf = (fieldId) => root.querySelector(`#${fieldId}`)?.closest('.form-group') || null;
        for (const section of SECTIONS) {
            let panel = root.querySelector(`#${section.id}`);
            if (!panel) {
                panel = document.createElement('section');
                panel.className = 'settings-panel';
                panel.id = section.id;
                panel.setAttribute('role', 'tabpanel');
            }
            for (const fieldId of section.fields || []) {
                const group = groupOf(fieldId);
                if (group) panel.append(group);
            }
            const head = document.createElement('header');
            head.className = 'settings-panel__head';
            head.innerHTML = `<h3 data-i18n="${section.label}">${this.t(section.label)}</h3>`
                + (section.note ? `<p class="settings-note" data-i18n="${section.note}">${this.t(section.note)}</p>` : '');
            panel.prepend(head);
            panels.append(panel);
        }
        // Save / reload / sign-out form the dialog footer, below the tabs.
        const actions = root.querySelector('.settings-tabs > .settings-actions');
        if (actions) root.querySelector('#formView')?.append(actions);
        // Whatever is left of the old catch-all tab (section titles) goes.
        root.querySelector('#tab-system')?.remove();
        panels.querySelectorAll(':scope > .settings-panel h4.settings-section-title').forEach((h) => {
            if (!h.closest('#tab-password')) h.remove();
        });

        bar.setAttribute('aria-orientation', 'vertical');
        bar.innerHTML = `
            <div class="settings-search">
                <input type="search" id="settingsSearch" class="settings-search__input" autocomplete="off" data-i18n-ph="settings.search.placeholder" placeholder="${this.t('settings.search.placeholder')}" aria-label="${this.t('settings.search.placeholder')}">
            </div>
            ${SECTIONS.map((s) => `<button class="settings-tab" type="button" role="tab" aria-selected="false" aria-controls="${s.id}" data-tab="${s.id}">${icon(ICONS[s.icon])}<span data-i18n="${s.label}">${this.t(s.label)}</span></button>`).join('')}`;
        const empty = document.createElement('p');
        empty.className = 'settings-search__empty';
        empty.hidden = true;
        empty.setAttribute('data-i18n', 'settings.search.empty');
        empty.textContent = this.t('settings.search.empty');
        panels.append(empty);

        // A raw ENV name reads better as a small tag next to a short title
        // (settings.field.<ENV>); without a title the description leads.
        root.querySelectorAll('#formView .form-group > label.settings-field-label').forEach((label) => {
            const next = label.nextElementSibling;
            const env = label.textContent.trim();
            if (!/^[A-Z0-9_]+$/.test(env) || !next?.classList.contains('settings-field-hint')) return;
            const group = label.closest('.form-group');
            label.classList.add('settings-env-key');
            group.classList.add('form-group--env');
            const key = `settings.field.${env}`;
            if (this.t(key) === key) return;
            const title = document.createElement('label');
            title.className = 'settings-field-title';
            if (label.htmlFor) title.htmlFor = label.htmlFor;
            title.setAttribute('data-i18n', key);
            title.textContent = this.t(key);
            label.before(title);
            group.classList.add('form-group--titled');
        });
    }

    // Prevents browsers and common password managers from treating ENV settings
    // as login/profile fields. Login and password-change inputs remain untouched.
    protectEnvironmentInputsFromAutofill(root) {
        const envInputs = root.querySelectorAll(
            '#formView input[id^="f_"]:not([id^="f_ADMIN_"])'
        );

        envInputs.forEach((input, index) => {
            input.setAttribute('name', `gharmonize_env_field_${index + 1}`);
            input.setAttribute('autocomplete', input.type === 'password' ? 'new-password' : 'off');
            input.setAttribute('autocapitalize', 'none');
            input.setAttribute('spellcheck', 'false');
            input.setAttribute('data-lpignore', 'true');
            input.setAttribute('data-1p-ignore', 'true');
            input.setAttribute('data-bwignore', 'true');
            input.setAttribute('data-form-type', 'other');
        });

        root.querySelectorAll('#formView form:not(#changePasswordForm)').forEach((form) => {
            form.setAttribute('autocomplete', 'off');
            form.setAttribute('data-form-type', 'other');
            form.setAttribute('data-lpignore', 'true');
        });
    }

    // Returns modal html used for the browser UI layer.
    getModalHTML() {
        return `
            <div class="settings-dialog">
                <div class="settings-dialog__header">
                    <h3 data-i18n="settings.title">Ayarlar</h3>
                    <button id="settingsClose" class="btn-outline">✖</button>
                </div>
                <div id="settingsBody" class="settings-dialog__body">
                    ${this.getLoginViewHTML()}
                    ${this.getFormViewHTML()}
                </div>
            </div>
        `;
    }

    // Returns login view html used for the browser UI layer.
    getLoginViewHTML() {
        return `
            <div id="loginView">
                <form id="loginForm" autocomplete="off">
                <div hidden>
                        <label
                            for="adminUserLogin"
                            class="settings-field-label"
                        >Admin Kullanıcı Adı</label>
                        <input id="adminUserLogin" type="text" name="username" autocomplete="username" value="admin" />
                    </div>
                    <label for="adminPass" class="settings-field-label" data-i18n="settings.adminPassword">Yönetici Şifresi</label>
                    <input id="adminPass" type="password" class="settings-input" autocomplete="current-password" autofocus />
                    <div id="adminError" class="settings-error" aria-live="polite" style="display:none"></div>
                    <div class="settings-actions settings-actions--end">
                        <button id="loginBtn" type="button" class="btn-primary" data-i18n="btn.login">Giriş yap</button>
                    </div>
                </form>
            </div>
        `;
    }

    // Shows notification in the browser UI layer.
    showNotification(message, type = 'info') {
    console.log(`[${type.toUpperCase()}] ${message}`);
    if (window.app?.showNotification) {
        window.app.showNotification(message, type);
        return;
    }

    this.showSimpleToast(message, type);
}

    // Handles tt in the browser UI layer.
    tt(key, fallback = '') {
      const v = this.t(key);
      if (!v || v === key) return fallback || v;
      return v;
    }

    // Shows simple toast in the browser UI layer.
    showSimpleToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        background: ${type === 'info' ? 'var(--accent)' :
                     type === 'success' ? 'var(--success)' :
                     type === 'error' ? 'var(--error)' : 'var(--accent)'};
        color: white;
        padding: 12px 16px;
        border-radius: 8px;
        z-index: 10000;
        box-shadow: 0 4px 12px rgba(0,0,0,0.15);
        animation: slideInRight 0.3s ease;
    `;
    toast.textContent = message;

    document.body.appendChild(toast);

    setTimeout(() => {
        toast.style.animation = 'slideOutRight 0.3s ease';
        setTimeout(() => {
            if (toast.parentNode) {
                toast.parentNode.removeChild(toast);
            }
        }, 300);
    }, 3000);
}

    // Handles refresh i18n in the browser UI layer.
    refreshI18n() {
      if (!this.modal) return;
      if (window.i18n?.apply) window.i18n.apply(this.modal);
      const toggleBtn = document.getElementById('toggleWidgetKeyBtn');
      if (toggleBtn) {
        const txt = this.t('settings.homepageWidgetKey.toggleTitle');
        toggleBtn.title = txt;
        toggleBtn.setAttribute('aria-label', txt);
      }
      const copyBtn = document.getElementById('copyWidgetKeyBtn');
      if (copyBtn) {
        const txt = this.t('settings.homepageWidgetKey.copyTitle');
        copyBtn.title = txt;
        copyBtn.setAttribute('aria-label', txt);
      }
    }

    // Returns form view html used for the browser UI layer.
    getFormViewHTML() {
    return `
        <div id="formView" style="display:none">
        <div class="settings-tabs">
            <div class="settings-tabs__bar" role="tablist" aria-label="${this.t('settings.tabs.ariaLabel')}">
            <button class="settings-tab" role="tab" aria-selected="false" data-tab="tab-system" data-i18n="settings.tabs.system"></button>
            <button class="settings-tab" role="tab" aria-selected="false" data-tab="tab-spotify" data-i18n="settings.tabs.spotify"></button>
            <button class="settings-tab" role="tab" aria-selected="false" data-tab="tab-youtube" data-i18n="settings.tabs.youtube"></button>
            <button class="settings-tab" role="tab" aria-selected="false" data-tab="tab-widget" data-i18n="settings.tabs.widgetKey"></button>
            <button class="settings-tab is-active" role="tab" aria-selected="true" data-tab="tab-updates" data-i18n="settings.tabs.updates"></button>
            <button class="settings-tab" role="tab" aria-selected="false" data-tab="tab-password" data-i18n="settings.tabs.password"></button>
            </div>

            <div class="settings-tabs__panels">
            <section class="settings-panel" id="tab-system" role="tabpanel">
                <div class="form-group">
                <label for="f_UPLOAD_MAX_BYTES" class="settings-field-label">UPLOAD_MAX_BYTES</label>
                <div class="settings-field-hint muted" data-i18n="settings.maxUpload"></div>
                <input id="f_UPLOAD_MAX_BYTES" type="text" placeholder="" data-i18n-ph="ph.maxUpload">
                </div>

                <div class="form-group">
                <label for="f_FRONTEND_UI" class="settings-field-label">FRONTEND_UI</label>
                <div class="settings-field-hint muted" data-i18n="settings.frontendUi">Açılışta kullanılacak ön uç: classic = mevcut UI, YTLive = müzik arayüzü, Player = Gharmonize Player (açık değilse classic açılır).</div>
                <select id="f_FRONTEND_UI">
                    <option value="classic">classic</option>
                    <option value="ytlive">YTLive</option>
                    <option value="player">Player</option>
                </select>
                </div>

                <h4 class="settings-section-title" data-i18n="settings.access.title">Erişim ve Giriş</h4>

                <div class="form-group">
                    <label for="f_GHARMONIZE_HOST" class="settings-field-label" data-i18n="settings.host.label">Sunucu adresi</label>
                    <div class="settings-field-hint muted" data-i18n="settings.host.hint">Ağdaki diğer cihazların (telefon, TV, başka bilgisayar) Gharmonize'a ve çalara bağlanabilmesi için "Ev ağı" seçin. Değişiklik yeniden başlatmadan uygulanır. Ağa açarken "Yönetici girişi" önerilir; Windows ilk seferde güvenlik duvarı izni isteyebilir.</div>
                    <select id="f_GHARMONIZE_HOST">
                        <option value="127.0.0.1" data-i18n="settings.host.loopback">Yalnızca bu bilgisayar (127.0.0.1)</option>
                        <option value="0.0.0.0" data-i18n="settings.host.all">Ev ağı / tüm ağlar (0.0.0.0)</option>
                        <option value="custom" data-i18n="settings.host.custom" hidden>Özel adres (.env)</option>
                    </select>
                    <div id="serverHostNote" class="settings-field-hint muted" hidden></div>
                </div>

                <div class="form-group">
                    <label for="f_GHARMONIZE_ACCESS_MODE" class="settings-field-label" data-i18n="settings.access.modeLabel">Giriş seçeneği</label>
                    <div class="settings-field-hint muted" data-i18n="settings.access.modeHint">Giriş yok mevcut davranışı korur. Yönetici girişi seçildiğinde uygulama açılmadan önce yönetici şifresi istenir.</div>
                    <select id="f_GHARMONIZE_ACCESS_MODE">
                        <option value="none" data-i18n="settings.access.modeNone">Giriş yok</option>
                        <option value="admin" data-i18n="settings.access.modeAdmin">Yönetici girişi</option>
                    </select>
                </div>

                <div id="temporaryAccessSettings" class="form-group" hidden>
                    <label class="settings-field-label settings-checkbox-row" for="f_GHARMONIZE_TEMP_ACCESS_ENABLED">
                        <input id="f_GHARMONIZE_TEMP_ACCESS_ENABLED" type="checkbox" value="1" />
                        <span data-i18n="settings.access.tempEnabled">Geçici yetkilendirmeye izin ver</span>
                    </label>
                    <div class="settings-field-hint muted" data-i18n="settings.access.tempHint">Giriş ekranındaki “Kullanım izni iste” düğmesi istemcinin IP adresini yöneticiye gönderir. Yönetici isteği onaylayabilir veya reddedebilir.</div>

                    <div id="temporaryAccessDuration" class="access-settings-duration" hidden>
                        <label>
                            <span data-i18n="settings.access.hours">Saat</span>
                            <input id="f_GHARMONIZE_TEMP_ACCESS_HOURS" type="number" min="0" max="23" step="1" value="1" />
                        </label>
                        <label>
                            <span data-i18n="settings.access.days">Gün</span>
                            <input id="f_GHARMONIZE_TEMP_ACCESS_DAYS" type="number" min="0" max="365" step="1" value="0" />
                        </label>
                        <label>
                            <span data-i18n="settings.access.months">Ay</span>
                            <input id="f_GHARMONIZE_TEMP_ACCESS_MONTHS" type="number" min="0" max="11" step="1" value="0" />
                        </label>
                        <label>
                            <span data-i18n="settings.access.years">Yıl</span>
                            <input id="f_GHARMONIZE_TEMP_ACCESS_YEARS" type="number" min="0" max="5" step="1" value="0" />
                        </label>
                    </div>
                </div>

                <h4 class="settings-section-title" data-i18n="settings.player.title">Gharmonize Player</h4>

                <div class="form-group">
                    <label class="settings-field-label settings-checkbox-row" for="f_GHARMONIZE_PLAYER_ENABLED">
                        <input id="f_GHARMONIZE_PLAYER_ENABLED" type="checkbox" value="1" />
                        <span data-i18n="settings.player.enabled">Gharmonize Player'ı etkinleştir</span>
                    </label>
                    <div class="settings-field-hint muted" data-i18n="settings.player.enabledHint">Kendi müzik arşivinden çalışan kişisel müzik çalar. Kapalıyken hiçbir player bileşeni çalışmaz ve sisteme yük bindirmez.</div>
                </div>

                <div id="playerRemoteSettings" class="form-group" hidden>
                    <label class="settings-field-label settings-checkbox-row" for="f_PLAYER_REMOTE_ALLOW">
                        <input id="f_PLAYER_REMOTE_ALLOW" type="checkbox" value="1" />
                        <span data-i18n="settings.player.remoteAllow">Dış bağlantılara izin ver</span>
                    </label>
                    <div class="settings-field-hint muted" data-i18n="settings.player.remoteHint">Yerel ağ (ev Wi-Fi) her zaman çalışır. Ev dışından erişim için bu izni ver; port açmadan güvenli erişim için Tailscale önerilir.</div>
                    <div id="playerRemoteModeWrap" hidden>
                        <label for="f_GHARMONIZE_PLAYER_REMOTE_ACCESS" class="settings-field-label" data-i18n="settings.player.remoteModeLabel">İzin verilen dış bağlantılar</label>
                        <select id="f_GHARMONIZE_PLAYER_REMOTE_ACCESS">
                            <option value="tunnel" data-i18n="settings.player.remoteTunnel">Cloudflare Tunnel (önerilen)</option>
                            <option value="tailscale" data-i18n="settings.player.remoteTailscale">Sadece Tailscale</option>
                            <option value="any" data-i18n="settings.player.remoteAny">Tüm internet (ters vekil / tünel ile)</option>
                        </select>
                        <div id="playerTunnelWrap" hidden>
                            <div class="settings-field-hint muted" data-i18n="settings.player.tunnelHint">Port açmadan, telefona ek uygulama kurmadan dışarıdan erişim. Gharmonize gerekli cloudflared aracını kendisi indirir; internete yalnızca çalar açılır.</div>
                            <label for="f_GHARMONIZE_PLAYER_TUNNEL_MODE" class="settings-field-label" data-i18n="settings.player.tunnelMode">Tünel türü</label>
                            <select id="f_GHARMONIZE_PLAYER_TUNNEL_MODE">
                                <option value="quick" data-i18n="settings.player.tunnelQuick">Hızlı — hesap gerekmez (adres her yeniden başlatmada değişir)</option>
                                <option value="token" data-i18n="settings.player.tunnelToken">Kalıcı — Cloudflare hesabımdaki tünel (sabit adres)</option>
                            </select>
                            <div id="playerTunnelTokenWrap" hidden>
                                <label for="f_GHARMONIZE_PLAYER_TUNNEL_TOKEN" class="settings-field-label" data-i18n="settings.player.tunnelTokenLabel">Tünel token'ı</label>
                                <input id="f_GHARMONIZE_PLAYER_TUNNEL_TOKEN" type="password" autocomplete="off" spellcheck="false" style="width:100%;" />
                                <label for="f_GHARMONIZE_PLAYER_TUNNEL_URL" class="settings-field-label" data-i18n="settings.player.tunnelUrlLabel">Genel adres</label>
                                <input id="f_GHARMONIZE_PLAYER_TUNNEL_URL" type="text" placeholder="https://muzik.alanadin.com" spellcheck="false" style="width:100%;" />
                                <div class="settings-field-hint muted" data-i18n="settings.player.tunnelTokenHint">Cloudflare Zero Trust → Networks → Tunnels'da bir tünel oluştur, token'ı buraya yapıştır. Public hostname hizmetini http://localhost:5185 olarak ayarla ve o adresi Genel adres alanına yaz.</div>
                            </div>
                        </div>
                    </div>
                </div>

                <div id="playerLanSettings" class="form-group" hidden>
                    <label class="settings-field-label settings-checkbox-row" for="f_GHARMONIZE_PLAYER_LISTEN">
                        <input id="f_GHARMONIZE_PLAYER_LISTEN" type="checkbox" value="1" />
                        <span data-i18n="settings.player.listen">Ev ağındaki cihazlar bağlanabilsin (yalnızca çalar, ayrı port)</span>
                    </label>
                    <div class="settings-field-hint muted" data-i18n="settings.player.listenHint">Telefon ve diğer cihazlar çalara bu porttan ulaşır; Gharmonize'ın geri kalanı ağa açılmaz. Masaüstü uygulamasında telefondan dinlemek ve Tailscale için gereklidir. Docker'da Gharmonize zaten ağa açık olduğundan gerekmez.</div>
                    <div id="playerPortWrap" hidden>
                        <label for="f_GHARMONIZE_PLAYER_PORT" class="settings-field-label" data-i18n="settings.player.port">Çalar portu</label>
                        <input id="f_GHARMONIZE_PLAYER_PORT" type="number" min="1024" max="65535" step="1" value="5175" style="width:100%;" />
                    </div>
                </div>

                <div class="form-group">
                <label for="f_YOUTUBE_QUICK_ADD_LIMIT" class="settings-field-label">YOUTUBE_QUICK_ADD_LIMIT</label>
                <div class="settings-field-hint muted" data-i18n="settings.youtubeQuickAddLimit">YTLive'da YouTube playlist + butonu ile eklenecek ilk parça sayısı.</div>
                <input id="f_YOUTUBE_QUICK_ADD_LIMIT" type="number" min="1" max="100" placeholder="25" style="width:100%;">
                </div>

                <div class="form-group">
                    <label
                        for="f_YTLIVE_MUSIC_TITLE"
                        class="settings-field-label">YTLIVE_MUSIC_TITLE</label>

                    <div
                        class="settings-field-hint muted"
                        data-i18n="settings.ytliveMusicTitle">
                        YTLive oynatıcı boş durumunda gösterilecek ana başlık. Boş bırakılırsa “Gharmonize Music” kullanılır.
                    </div>

                    <input
                        id="f_YTLIVE_MUSIC_TITLE"
                        type="text"
                        maxlength="120"
                        placeholder="Gharmonize Music"
                        data-i18n-ph="ph.ytliveMusicTitle">
                </div>

                <div class="form-group">
                    <label
                        for="f_YTLIVE_MUSIC_SUBTITLE"
                        class="settings-field-label"
                    >YTLIVE_MUSIC_SUBTITLE</label>

                    <div
                        class="settings-field-hint muted"
                        data-i18n="settings.ytliveMusicSubtitle">
                        Ana başlığın altında gösterilecek açıklama. Boş bırakılırsa seçili dilin varsayılan açıklaması kullanılır.
                    </div>

                    <input
                        id="f_YTLIVE_MUSIC_SUBTITLE"
                        type="text"
                        maxlength="300"
                        placeholder="YouTube içeriklerini ara, oynat ve dönüşüm kuyruğuna ekle."
                        data-i18n-ph="ph.ytliveMusicSubtitle">
                </div>

                <div class="form-group">
                <label for="f_TRACK_EXTRACTOR_SHELL_INTEGRATION" class="settings-field-label">TRACK_EXTRACTOR_SHELL_INTEGRATION</label>
                <div class="settings-field-hint muted" data-i18n="settings.trackExtractorShellIntegration"></div>
                <select id="f_TRACK_EXTRACTOR_SHELL_INTEGRATION">
                    <option value="1">1</option>
                    <option value="0">0</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_YTDLP_BIN" class="settings-field-label">YTDLP_BIN</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytdlpBin"></div>
                <input id="f_YTDLP_BIN" type="text" placeholder="'C:/tools/yt-dlp.exe'" data-i18n-ph="ph.ytdlpBin">
                </div>

                <div class="form-group">
                <label for="f_FFMPEG_BIN" class="settings-field-label">FFMPEG_BIN</label>
                <div class="settings-field-hint muted" data-i18n="settings.ffmpegBin"></div>
                <input id="f_FFMPEG_BIN" type="text" placeholder="" data-i18n-ph="ph.ffmpegBin">
                </div>

                <div class="form-group">
                <label for="f_MKVMERGE_BIN" class="settings-field-label">MKVMERGE_BIN</label>
                <div class="settings-field-hint muted" data-i18n="settings.mkvmergeBin"></div>
                <input id="f_MKVMERGE_BIN" type="text" placeholder="" data-i18n-ph="ph.mkvmergeBin">
                </div>

                <div class="form-group">
                <label for="f_DENO_BIN" class="settings-field-label">DENO_BIN</label>
                <div class="settings-field-hint muted" data-i18n="settings.denoBin"></div>
                <input id="f_DENO_BIN" type="text" placeholder="" data-i18n-ph="ph.denoBin">
                </div>

                <div class="form-group">
                <label for="f_GHARMONIZE_FFMPEG_CHANNEL" class="settings-field-label">GHARMONIZE_FFMPEG_CHANNEL</label>
                <div class="settings-field-hint muted" data-i18n="settings.ffmpegChannel"></div>
                <select id="f_GHARMONIZE_FFMPEG_CHANNEL">
                    <option value="stable" data-i18n="settings.ffmpegChannelStable">stable (recommended)</option>
                    <option value="master" data-i18n="settings.ffmpegChannelMaster">master (development)</option>
                </select>
                <div id="ffmpegMasterWarning" class="settings-field-hint muted" role="status" hidden data-i18n="settings.ffmpegChannelMasterWarning">⚠ Master is a development build. If you use an NVIDIA GPU, NVENC requires a compatible driver supporting API 13.1. On incompatible devices, NVIDIA hardware encoding may not work; FFmpeg/FFprobe and software conversion remain available. You can still choose master.</div>
                </div>

                <div class="form-group">
                <label for="f_GHARMONIZE_WEB_BINARIES" class="settings-field-label">GHARMONIZE_WEB_BINARIES</label>
                <div class="settings-field-hint muted" data-i18n="settings.webBinaries"></div>
                <select id="f_GHARMONIZE_WEB_BINARIES">
                    <option value="1" data-i18n="settings.option.on">On</option>
                    <option value="0" data-i18n="settings.option.off">Off</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_GHARMONIZE_UPDATE_CHECK" class="settings-field-label">GHARMONIZE_UPDATE_CHECK</label>
                <div class="settings-field-hint muted" data-i18n="settings.updateCheck"></div>
                <select id="f_GHARMONIZE_UPDATE_CHECK">
                    <option value="1" data-i18n="settings.option.on">On</option>
                    <option value="0" data-i18n="settings.option.off">Off</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_YTDLP_AUDIO_LIMIT_RATE" class="settings-field-label">YTDLP_AUDIO_LIMIT_RATE</label>
                <div class="settings-field-hint muted" data-i18n="settings.audioLimitRate"></div>
                <input id="f_YTDLP_AUDIO_LIMIT_RATE" type="text" maxlength="14" placeholder="2M">
                </div>

                <div class="form-group">
                <label for="f_YTDLP_FRAGMENT_CONCURRENCY" class="settings-field-label">YTDLP_FRAGMENT_CONCURRENCY</label>
                <div class="settings-field-hint muted" data-i18n="settings.fragmentConcurrency"></div>
                <input id="f_YTDLP_FRAGMENT_CONCURRENCY" type="number" min="1" max="16" step="1" placeholder="4">
                </div>

                <div class="form-group">
                <label for="f_FILENAME_TEMPLATE" class="settings-field-label">FILENAME_TEMPLATE</label>
                <div class="settings-field-hint muted" data-i18n="settings.filenameTemplate"></div>
                <input id="f_FILENAME_TEMPLATE" type="text" maxlength="200" placeholder="%(artist|album_artist)s - %(track|title)s">
                </div>

                <div class="form-group">
                <label for="f_FILENAME_TEMPLATE_VIDEO" class="settings-field-label">FILENAME_TEMPLATE_VIDEO</label>
                <div class="settings-field-hint muted" data-i18n="settings.filenameTemplateVideo"></div>
                <input id="f_FILENAME_TEMPLATE_VIDEO" type="text" maxlength="200" placeholder="%(title)s">
                </div>

                <div class="form-group">
                <label for="f_APPLE_TAG_FALLBACK" class="settings-field-label">APPLE_TAG_FALLBACK</label>
                <div class="settings-field-hint muted" data-i18n="settings.appleTagFallback"></div>
                <select id="f_APPLE_TAG_FALLBACK">
                    <option value="1" data-i18n="settings.option.on">On</option>
                    <option value="0" data-i18n="settings.option.off">Off</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_RETAG_ONLINE_METADATA" class="settings-field-label">RETAG_ONLINE_METADATA</label>
                <div class="settings-field-hint muted" data-i18n="settings.retagOnline"></div>
                <select id="f_RETAG_ONLINE_METADATA">
                    <option value="1" data-i18n="settings.option.on">On</option>
                    <option value="0" data-i18n="settings.option.off">Off</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_TRUST_PROXY" class="settings-field-label">TRUST_PROXY</label>
                <div class="settings-field-hint muted" data-i18n="settings.trustProxy"></div>
                <input id="f_TRUST_PROXY" type="number" min="0" max="16" step="1" value="0" placeholder="0">
                </div>

                <div class="form-group">
                <label for="f_MEDIA_COMMENT" class="settings-field-label">MEDIA_COMMENT</label>
                <div class="settings-field-hint muted" data-i18n="settings.mediaComment"></div>
                <input id="f_MEDIA_COMMENT" type="text" placeholder="Gharmonize" data-i18n-ph="ph.mediaComment">
                </div>

                <div class="form-group">
                <label for="f_TITLE_CLEAN_PIPE" class="settings-field-label">TITLE_CLEAN_PIPE</label>
                <div class="settings-field-hint muted" data-i18n="settings.titleCleanPipe"></div>
                <select id="f_TITLE_CLEAN_PIPE">
                    <option value="1">1</option>
                    <option value="0">0</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_CLEAN_SUFFIXES" class="settings-field-label">CLEAN_SUFFIXES</label>
                <div class="settings-field-hint muted" data-i18n="settings.cSuffixes"></div>
                <input id="f_CLEAN_SUFFIXES" type="text" placeholder="''" data-i18n-ph="ph.cSuffixes">
                </div>

                <div class="form-group">
                <label for="f_CLEAN_PHRASES" class="settings-field-label">CLEAN_PHRASES</label>
                <div class="settings-field-hint muted" data-i18n="settings.cPhrases"></div>
                <input id="f_CLEAN_PHRASES" type="text" placeholder="''" data-i18n-ph="ph.cPhrases">
                </div>

                <div class="form-group">
                <label for="f_CLEAN_PARENS" class="settings-field-label">CLEAN_PARENS</label>
                <div class="settings-field-hint muted" data-i18n="settings.cParens"></div>
                <input id="f_CLEAN_PARENS" type="text" placeholder="''" data-i18n-ph="ph.cParens">
                </div>

                <div class="form-group">
                <label for="f_PREVIEW_MAX_ENTRIES" class="settings-field-label">PREVIEW_MAX_ENTRIES</label>
                <div class="settings-field-hint muted" data-i18n="settings.previewMaxEntries">Önizleme/otomix için maksimum parça sayısı</div>
                <input id="f_PREVIEW_MAX_ENTRIES" type="number" min="1" placeholder="50" data-i18n-ph="ph.previewMaxEntries">
                </div>

                <div class="form-group">
                <label for="f_AUTOMIX_ALL_TIMEOUT_MS" class="settings-field-label">AUTOMIX_ALL_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.automixAllTimeout">Otomatik karışım tüm isteği için timeout (ms)</div>
                <input id="f_AUTOMIX_ALL_TIMEOUT_MS" type="number" min="1000" placeholder="30000" data-i18n-ph="ph.automixAllTimeout">
                </div>

                <div class="form-group">
                <label for="f_AUTOMIX_PAGE_TIMEOUT_MS" class="settings-field-label">AUTOMIX_PAGE_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.automixPageTimeout">Otomatik karışım sayfası için timeout (ms)</div>
                <input id="f_AUTOMIX_PAGE_TIMEOUT_MS" type="number" min="1000" placeholder="15000" data-i18n-ph="ph.automixPageTimeout">
                </div>

                <div class="form-group">
                <label for="f_PLAYLIST_ALL_TIMEOUT_MS" class="settings-field-label">PLAYLIST_ALL_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.playlistAllTimeout">Playlist tüm isteği için timeout (ms)</div>
                <input id="f_PLAYLIST_ALL_TIMEOUT_MS" type="number" min="1000" placeholder="45000" data-i18n-ph="ph.playlistAllTimeout">
                </div>

                <div class="form-group">
                <label for="f_PLAYLIST_PAGE_TIMEOUT_MS" class="settings-field-label">PLAYLIST_PAGE_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.playlistPageTimeout">Playlist sayfası için timeout (ms)</div>
                <input id="f_PLAYLIST_PAGE_TIMEOUT_MS" type="number" min="1000" placeholder="15000" data-i18n-ph="ph.playlistPageTimeout">
                </div>

                <div class="form-group">
                <label for="f_PLAYLIST_META_TIMEOUT_MS" class="settings-field-label">PLAYLIST_META_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.playlistMetaTimeout">Playlist metadata için timeout (ms)</div>
                <input id="f_PLAYLIST_META_TIMEOUT_MS" type="number" min="1000" placeholder="10000" data-i18n-ph="ph.playlistMetaTimeout">
                </div>

                <div class="form-group">
                <label for="f_PLAYLIST_META_FALLBACK_TIMEOUT_MS" class="settings-field-label">PLAYLIST_META_FALLBACK_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.playlistMetaFallback">Playlist metadata fallback için timeout (ms)</div>
                <input id="f_PLAYLIST_META_FALLBACK_TIMEOUT_MS" type="number" min="1000" placeholder="5000" data-i18n-ph="ph.playlistMetaFallback">
                </div>
            </section>

            <section class="settings-panel" id="tab-spotify" role="tabpanel">
                <form id="settingsForm" autocomplete="off">
                <div class="form-group">
                    <label for="f_SPOTIFY_CLIENT_ID" class="settings-field-label">SPOTIFY_CLIENT_ID</label>
                    <div class="settings-field-hint muted" data-i18n="settings.spotifyClientId"></div>
                    <input id="f_SPOTIFY_CLIENT_ID" name="gharmonize_spotify_client_id" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" data-lpignore="true" data-1p-ignore>
                </div>

                <div class="form-group">
                    <label for="f_SPOTIFY_CLIENT_SECRET" class="settings-field-label">SPOTIFY_CLIENT_SECRET</label>
                    <div class="settings-field-hint muted" data-i18n="settings.spotifyClientSecret"></div>
                    <input id="f_SPOTIFY_CLIENT_SECRET" name="gharmonize_spotify_client_secret" type="password" placeholder="••••••••" data-i18n-ph="ph.spotifyClientSecret" autocomplete="new-password" autocapitalize="none" spellcheck="false" data-lpignore="true" data-1p-ignore>
                </div>

                <div class="form-group">
                    <label for="f_DEEZER_ARL" class="settings-field-label">DEEZER_ARL</label>
                    <div class="settings-field-hint muted" data-i18n="settings.deezerArl"></div>
                    <input id="f_DEEZER_ARL" type="password" placeholder="••••••••" data-i18n-ph="ph.deezerArl" autocomplete="new-password" autocapitalize="none" spellcheck="false" data-lpignore="true" data-1p-ignore data-bwignore="true">
                </div>

                <div class="form-group">
                    <label for="f_SPOTIFY_MARKET" class="settings-field-label">SPOTIFY_MARKET</label>
                    <div class="settings-field-hint muted" data-i18n="settings.spotifyMarket"></div>
                    <input id="f_SPOTIFY_MARKET" type="text" placeholder="TR, US, GB vb." data-i18n-ph="ph.spotifyMarket">
                </div>

                <div class="form-group">
                    <label for="f_SPOTIFY_DEBUG_MARKET" class="settings-field-label">SPOTIFY_DEBUG_MARKET</label>
                    <div class="settings-field-hint muted" data-i18n="settings.spotifyDebugMarket"></div>
                    <select id="f_SPOTIFY_DEBUG_MARKET">
                    <option value="1">1</option>
                    <option value="0">0</option>
                    </select>
                </div>

                <div class="form-group">
                    <label for="f_SPOTIFY_FALLBACK_MARKETS" class="settings-field-label">SPOTIFY_FALLBACK_MARKETS</label>
                    <div class="settings-field-hint muted" data-i18n="settings.spotifyFallbackMarkets"></div>
                    <input id="f_SPOTIFY_FALLBACK_MARKETS" type="text" placeholder="US,GB,DE,FR" data-i18n-ph="ph.spotifyFallbackMarkets">
                </div>

                <div class="form-group">
                    <label for="f_PREFER_SPOTIFY_TAGS" class="settings-field-label">PREFER_SPOTIFY_TAGS</label>
                    <div class="settings-field-hint muted" data-i18n="settings.preferSpotifyTags"></div>
                    <select id="f_PREFER_SPOTIFY_TAGS">
                    <option value="1">1</option>
                    <option value="0">0</option>
                    </select>
                </div>

                <div class="form-group">
                    <label for="f_ENRICH_SPOTIFY_FOR_YT" class="settings-field-label">ENRICH_SPOTIFY_FOR_YT</label>
                    <div class="settings-field-hint muted" data-i18n="settings.enrichSpforYy"></div>
                    <select id="f_ENRICH_SPOTIFY_FOR_YT">
                    <option value="1">1</option>
                    <option value="0">0</option>
                    </select>
                </div>
                </form>
            </section>

            <section class="settings-panel" id="tab-youtube" role="tabpanel">
                <div class="form-group">
                <label for="f_YT_SEARCH_RESULTS" class="settings-field-label">YT_SEARCH_RESULTS</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytSearchResults"></div>
                <input id="f_YT_SEARCH_RESULTS" type="number" min="1" placeholder="10" data-i18n-ph="ph.ytSearchResults">
                </div>

                <div class="form-group">
                <label for="f_YOUTUBE_HOURLY_BUDGET" class="settings-field-label">YOUTUBE_HOURLY_BUDGET</label>
                <div class="settings-field-hint muted" data-i18n="settings.youtubeHourlyBudget"></div>
                <input id="f_YOUTUBE_HOURLY_BUDGET" type="number" min="0" max="2000" step="10" placeholder="0">
                </div>

                <div class="form-group">
                <label for="f_YT_SEARCH_TIMEOUT_MS" class="settings-field-label">YT_SEARCH_TIMEOUT_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytSearchTimeout"></div>
                <input id="f_YT_SEARCH_TIMEOUT_MS" type="number" min="1000" placeholder="25000" data-i18n-ph="ph.ytSearchTimeout">
                </div>

                <div class="form-group">
                <label for="f_YT_SEARCH_STAGGER_MS" class="settings-field-label">YT_SEARCH_STAGGER_MS</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytSearchStagger"></div>
                <input id="f_YT_SEARCH_STAGGER_MS" type="number" min="0" placeholder="200" data-i18n-ph="ph.ytSearchStagger">
                </div>

                <div class="form-group">
                <label for="f_YT_UI_FORCE_COOKIES" class="settings-field-label">YT_UI_FORCE_COOKIES</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytUiForceCookies"></div>
                <select id="f_YT_UI_FORCE_COOKIES">
                    <option value="1">1</option>
                    <option value="0">0</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_YT_DEFAULT_REGION" class="settings-field-label">YT_DEFAULT_REGION</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytDefaultRegion"></div>
                <input id="f_YT_DEFAULT_REGION" type="text" placeholder="ör: TR, US (boş = kapalı)" data-i18n-ph="ph.ytDefaultRegion">
                </div>

                <div class="form-group">
                <label for="f_YT_LANG" class="settings-field-label">YT_LANG</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytLang"></div>
                <input id="f_YT_LANG" type="text" placeholder="en-US, tr-TR ..." data-i18n-ph="ph.ytLang">
                </div>

                <div class="form-group">
                <label for="f_YTM_AUTH_USER" class="settings-field-label">YTM_AUTH_USER</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytmAuthUser"></div>
                <input id="f_YTM_AUTH_USER" type="number" min="0" step="1" placeholder="0" data-i18n-ph="ph.ytmAuthUser">
                </div>

                <div class="form-group">
                <label for="f_YT_ACCEPT_LANGUAGE" class="settings-field-label">YT_ACCEPT_LANGUAGE</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytAcceptLang"></div>
                <input id="f_YT_ACCEPT_LANGUAGE" type="text" placeholder="en-US,en;q=0.8 (opsiyonel)" data-i18n-ph="ph.ytAcceptLang">
                </div>

                <div class="form-group">
                <label for="f_YT_FORCE_IPV4" class="settings-field-label">YT_FORCE_IPV4</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytForceIpv4"></div>
                <select id="f_YT_FORCE_IPV4">
                    <option value="1">1</option>
                    <option value="0">0</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_YT_403_WORKAROUNDS" class="settings-field-label">YT_403_WORKAROUNDS</label>
                <div class="settings-field-hint muted" data-i18n="settings.workarounds"></div>
                <select id="f_YT_403_WORKAROUNDS">
                    <option value="1">1</option>
                    <option value="0">0</option>
                </select>
                </div>

                <div class="form-group">
                <label for="f_YTDLP_UA" class="settings-field-label">YTDLP_UA</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytdlpUA"></div>
                <input id="f_YTDLP_UA" type="text" placeholder="User-Agent (opsiyonel)" data-i18n-ph="ph.ytdlpUA">
                </div>

                <div class="form-group">
                <label for="f_YTDLP_COOKIES" class="settings-field-label">YTDLP_COOKIES</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytdlpCookies"></div>
                <input id="f_YTDLP_COOKIES" type="text" placeholder="/path/to/cookies.txt (opsiyonel)" data-i18n-ph="ph.ytdlpCookies">
                <div class="settings-field-hint settings-field-warning" role="note" data-i18n="settings.cookies.accountWarning"></div>
                </div>

                <div class="form-group">
                <label for="f_YTDLP_COOKIES_FROM_BROWSER" class="settings-field-label">YTDLP_COOKIES_FROM_BROWSER</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytdlpBrowser"></div>
                <select id="f_YTDLP_COOKIES_FROM_BROWSER">
                    <option value="" data-i18n="common.off"></option>
                    <option value="chrome">chrome</option>
                    <option value="chromium">chromium</option>
                    <option value="firefox">firefox</option>
                    <option value="edge">edge</option>
                </select>
                <div class="settings-field-hint settings-field-warning" role="note" data-i18n="settings.cookies.accountWarning"></div>
                </div>

                <div class="form-group">
                <label for="f_YTDLP_EXTRA" class="settings-field-label">YTDLP_EXTRA</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytdlpExtra"></div>
                <input id="f_YTDLP_EXTRA" name="gharmonize_ytdlp_extra" type="text" placeholder="Ek argümanlar, ör: --http-chunk-size 10M" data-i18n-ph="ph.ytdlpExtra" autocomplete="off" autocapitalize="none" spellcheck="false" data-lpignore="true" data-1p-ignore>
                </div>

                <div class="form-group">
                <label for="f_YT_STRIP_COOKIES" class="settings-field-label">YT_STRIP_COOKIES</label>
                <div class="settings-field-hint muted" data-i18n="settings.ytdlpSCookies"></div>
                <select id="f_YT_STRIP_COOKIES">
                    <option value="0">0</option>
                    <option value="1">1</option>
                </select>
                </div>
            </section>

            <section class="settings-panel" id="tab-widget" role="tabpanel">
                <div class="form-group">
                <label for="f_HOMEPAGE_WIDGET_KEY" class="settings-field-label">HOMEPAGE_WIDGET_KEY</label>
                <div
                    class="settings-field-hint muted"
                    data-i18n="settings.homepageWidgetKey.hint"
                >${this.t('settings.homepageWidgetKey.hint')}</div>

                <div style="display:flex; gap:8px; align-items:center;">
                    <input id="f_HOMEPAGE_WIDGET_KEY" type="password" placeholder="••••••••" autocomplete="off" style="flex:1;">

                    <button
                    id="toggleWidgetKeyBtn"
                    type="button"
                    class="btn-outline"
                    title="${this.t('settings.homepageWidgetKey.toggleTitle')}"
                    aria-label="${this.t('settings.homepageWidgetKey.toggleTitle')}"
                    data-i18n-title="settings.homepageWidgetKey.toggleTitle"
                    data-i18n-aria="settings.homepageWidgetKey.toggleTitle"
                    style="width:42px; padding:0; display:flex; align-items:center; justify-content:center;">
                    👁️
                    </button>

                    <button
                    id="copyWidgetKeyBtn"
                    type="button"
                    class="btn-outline"
                    title="${this.t('settings.homepageWidgetKey.copyTitle')}"
                    aria-label="${this.t('settings.homepageWidgetKey.copyTitle')}"
                    data-i18n-title="settings.homepageWidgetKey.copyTitle"
                    data-i18n-aria="settings.homepageWidgetKey.copyTitle"
                    style="width:42px; padding:0; display:flex; align-items:center; justify-content:center;">
                    📋
                    </button>

                    <button
                    id="genWidgetKeyBtn"
                    type="button"
                    class="btn-outline"
                    data-i18n="settings.homepageWidgetKey.rotateBtn"
                    >${this.t('settings.homepageWidgetKey.rotateBtn')}</button>
                </div>
                </div>
            </section>

            <section class="settings-panel is-active" id="tab-updates" role="tabpanel">
                <div class="form-group">
                <span class="settings-field-label" data-i18n="version.updateCheck">
                    ${this.t('version.updateCheck')}
                </span>
                <div style="display:flex; gap:8px;">
                    <button type="button" id="checkUpdatesBtn" class="btn-outline" style="flex:1;" data-i18n="version.checkUpdates">
                    ${this.t('version.checkUpdates')}
                    </button>
                </div>
                </div>

                <div class="form-group">
                <span class="settings-field-label" data-i18n="settings.binaryRefreshTitle">
                    ${this.t('settings.binaryRefreshTitle')}
                </span>
                <div class="settings-field-hint muted" data-i18n="settings.binaryRefreshHint">
                    ${this.t('settings.binaryRefreshHint')}
                </div>
                <div style="display:flex; gap:8px;">
                    <button type="button" id="refreshBinariesBtn" class="btn-outline" style="flex:1;" data-i18n="settings.binaryRefreshBtn">
                    ${this.t('settings.binaryRefreshBtn')}
                    </button>
                    <button type="button" id="showToolsBtn" class="btn-outline" style="flex:1;" data-i18n="settings.showTools">
                    ${this.t('settings.showTools')}
                    </button>
                </div>
                <div id="refreshBinariesResult" class="settings-field-hint muted"></div>
                </div>
            </section>

            <section class="settings-panel" id="tab-password" role="tabpanel">
                <form id="changePasswordForm" autocomplete="off">
                <div hidden>
                    <label for="adminUserChange" class="settings-field-label">Admin Kullanıcı Adı</label>
                    <input id="adminUserChange" type="text" name="username" autocomplete="username" value="admin" />
                </div>

                <h4 class="settings-section-title" data-i18n="settings.adminPassword">Yönetici Şifresi</h4>

                <div class="form-group">
                    <label for="f_ADMIN_OLD" class="settings-field-label" data-i18n="settings.currentPassword">Eski Şifre</label>
                    <input id="f_ADMIN_OLD" type="password" placeholder="••••••••" data-i18n-ph="settings.currentPassword" autocomplete="current-password" />
                </div>

                <div class="form-group">
                    <label for="f_ADMIN_NEW" class="settings-field-label" data-i18n="settings.newPassword">Yeni Şifre</label>
                    <input id="f_ADMIN_NEW" type="password" placeholder="En az 8 karakter, büyük harf ve rakam" data-i18n-ph="settings.newPassword" autocomplete="new-password" />
                </div>

                <div class="form-group">
                    <label for="f_ADMIN_NEW2" class="settings-field-label" data-i18n="settings.newPassword2">Yeni Şifre (Tekrar)</label>
                    <input id="f_ADMIN_NEW2" type="password" placeholder="Yeni Şifre (Tekrar)" data-i18n-ph="settings.newPassword2" autocomplete="new-password" />
                </div>

                <div class="settings-actions settings-actions--end">
                    <button id="changePassBtn" type="button" class="btn-primary" data-i18n="btn.changePassword">Şifreyi Güncelle</button>
                </div>
                </form>
            </section>
            </div>

            <div class="settings-actions settings-actions--between">
            <button id="logoutBtn" type="button" class="btn-outline" data-i18n="btn.logout">Çıkış</button>
            <div class="settings-actions__right">
                <button id="reloadBtn" type="button" class="btn-outline" data-i18n="btn.reload">Yenile</button>
                <button id="saveBtn" type="button" class="btn-primary" data-i18n="btn.save">Kaydet</button>
            </div>
            </div>
        </div>
        </div>
    `;
    }

    // Updates event listeners used for the browser UI layer.
    setupEventListeners() {
    document.getElementById('settingsClose').onclick = () => this.close();
    document.getElementById('loginBtn').onclick = () => this.doLogin();
    document.getElementById('logoutBtn').onclick = () => this.doLogout();
    document.getElementById('checkUpdatesBtn').onclick = () => {
        if (window.versionManager) {
            window.versionManager.checkNow();
            this.showNotification(this.t('version.checkingProgress'), 'info');
        } else {
            console.error('VersionManager not available');
            this.showNotification(this.t('version.systemUnavailable'), 'error');
        }
    };
    document.getElementById('refreshBinariesBtn').onclick = () => this.refreshBinaries();
    document.getElementById('showToolsBtn').onclick = () => window.dispatchEvent(new CustomEvent('gharmonize:tools-window'));

    document.getElementById('reloadBtn').onclick = () => this.loadSettings();
    document.getElementById('saveBtn').onclick = () => this.saveSettings();
    document.getElementById('f_GHARMONIZE_FFMPEG_CHANNEL')?.addEventListener('change', () => this.syncFfmpegChannelWarning());
    document.getElementById('changePassBtn').onclick = () => this.changePassword();
    document.getElementById('f_GHARMONIZE_ACCESS_MODE')?.addEventListener('change', () => this.syncAccessControls());
    document.getElementById('f_GHARMONIZE_TEMP_ACCESS_ENABLED')?.addEventListener('change', () => this.syncAccessControls());
    document.getElementById('f_GHARMONIZE_PLAYER_ENABLED')?.addEventListener('change', () => this.syncPlayerControls());
    document.getElementById('f_GHARMONIZE_PLAYER_LISTEN')?.addEventListener('change', () => this.syncPlayerControls());
    document.getElementById('f_GHARMONIZE_PLAYER_REMOTE_ACCESS')?.addEventListener('change', () => this.syncPlayerControls());
    document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_MODE')?.addEventListener('change', () => this.syncPlayerControls());
    document.getElementById('f_PLAYER_REMOTE_ALLOW')?.addEventListener('change', (event) => {
        // External access is an explicit, confirmed consent.
        if (event.target.checked && !window.confirm(this.t('settings.player.remoteConfirm'))) {
            event.target.checked = false;
        }
        this.syncPlayerControls();
    });
    document.getElementById('genWidgetKeyBtn').onclick = () => this.generateHomepageWidgetKey();
    document.getElementById('toggleWidgetKeyBtn').onclick = () => this.toggleHomepageWidgetKeyVisibility();
    document.getElementById('copyWidgetKeyBtn').onclick = () => this.copyHomepageWidgetKey();
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && this.modal.style.display === 'flex') {
            const loginView = document.getElementById('loginView');
            if (loginView && loginView.style.display !== 'none') {
                e.preventDefault();
                this.doLogin();
            }
        }
    });
    this.setupTabs();
        const toggleBtn = document.getElementById('toggleWidgetKeyBtn');
        if (toggleBtn) {
        const t = this.t('settings.homepageWidgetKey.toggleTitle');
        toggleBtn.title = t;
        toggleBtn.setAttribute('aria-label', t);
        }
        const copyBtn = document.getElementById('copyWidgetKeyBtn');
        if (copyBtn) {
        const t = this.t('settings.homepageWidgetKey.copyTitle');
        copyBtn.title = t;
        copyBtn.setAttribute('aria-label', t);
        }
    }

    // Refreshes runtime binaries from settings panel.
    async refreshBinaries() {
        const token = localStorage.getItem(this.tokenKey) || "";
        const btn = document.getElementById('refreshBinariesBtn');
        const resultEl = document.getElementById('refreshBinariesResult');

        try {
            if (resultEl) resultEl.textContent = this.t('settings.binaryRefreshRunning');
            btn?.classList.add('btn-loading');
            if (btn) btn.disabled = true;
            window.dispatchEvent(new CustomEvent('gharmonize:binaries-refresh-started'));

            const r = await fetch('/api/settings/refresh-binaries', {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + token }
            });

            if (r.status === 401) {
                this.showLogin();
                return;
            }

            if (!r.ok) {
                const e = await r.json().catch(() => ({}));
                throw new Error(e?.error?.message || this.t('settings.binaryRefreshFailed'));
            }

            const data = await r.json();
            const summary = this.t('settings.binaryRefreshResult', {
                ffmpeg: data?.binaries?.ffmpeg?.version || 'unknown',
                ffprobe: data?.binaries?.ffprobe?.version || 'unknown',
                mkvmerge: data?.binaries?.mkvmerge?.version || 'unknown',
                ytdlp: data?.binaries?.ytdlp?.version || 'unknown',
                deno: data?.binaries?.deno?.version || 'unknown'
            });

            if (resultEl) resultEl.textContent = summary;
            this.showNotification(this.t('settings.binaryRefreshDone'), 'success');
        } catch (e) {
            if (resultEl) resultEl.textContent = this.t('settings.binaryRefreshFailed');
            this.showNotification(`${this.t('settings.binaryRefreshFailed')}: ${e.message}`, 'error');
        } finally {
            btn?.classList.remove('btn-loading');
            if (btn) btn.disabled = false;
        }
    }

    // Keeps temporary-authorization controls aligned with the selected access mode.
    syncPlayerControls() {
        const enabled = !!document.getElementById('f_GHARMONIZE_PLAYER_ENABLED')?.checked;
        const remote = !!document.getElementById('f_PLAYER_REMOTE_ALLOW')?.checked;
        const wrapper = document.getElementById('playerRemoteSettings');
        const modeWrap = document.getElementById('playerRemoteModeWrap');
        if (wrapper) wrapper.hidden = !enabled;
        if (modeWrap) modeWrap.hidden = !enabled || !remote;
        const lanWrap = document.getElementById('playerLanSettings');
        const portWrap = document.getElementById('playerPortWrap');
        if (lanWrap) lanWrap.hidden = !enabled;
        if (portWrap) portWrap.hidden = !enabled || !document.getElementById('f_GHARMONIZE_PLAYER_LISTEN')?.checked;
        const method = document.getElementById('f_GHARMONIZE_PLAYER_REMOTE_ACCESS')?.value;
        const tunnelWrap = document.getElementById('playerTunnelWrap');
        const tokenWrap = document.getElementById('playerTunnelTokenWrap');
        if (tunnelWrap) tunnelWrap.hidden = !enabled || !remote || method !== 'tunnel';
        if (tokenWrap) tokenWrap.hidden = document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_MODE')?.value !== 'token';
    }

    applyServerHost(choice, info = {}) {
        const select = document.getElementById('f_GHARMONIZE_HOST');
        const note = document.getElementById('serverHostNote');
        if (!select) return;
        const value = ['127.0.0.1', '0.0.0.0'].includes(choice) ? choice : 'custom';
        const custom = select.querySelector('option[value="custom"]');
        if (custom) {
            custom.hidden = value !== 'custom';
            custom.textContent = `${this.t('settings.host.custom')}${info?.current && value === 'custom' ? `: ${info.current}` : ''}`;
        }
        select.value = value;
        select.disabled = !!info?.locked;
        if (note) {
            note.hidden = !info?.locked;
            note.textContent = info?.locked ? this.t('settings.host.locked', { host: info.current || '' }) : '';
        }
    }

    // Switches and fields whose values the server describes and checks itself.
    // In Docker, automatic tool updates have their own variable.
    applyRuledSettings(settings, { toolUpdatesKey = 'GHARMONIZE_WEB_BINARIES', lockedSettings = [] } = {}) {
        this.ruledSettings = {
            GHARMONIZE_WEB_BINARIES: toolUpdatesKey,
            GHARMONIZE_UPDATE_CHECK: 'GHARMONIZE_UPDATE_CHECK',
            YTDLP_AUDIO_LIMIT_RATE: 'YTDLP_AUDIO_LIMIT_RATE',
            YTDLP_FRAGMENT_CONCURRENCY: 'YTDLP_FRAGMENT_CONCURRENCY',
            FILENAME_TEMPLATE: 'FILENAME_TEMPLATE',
            FILENAME_TEMPLATE_VIDEO: 'FILENAME_TEMPLATE_VIDEO',
            APPLE_TAG_FALLBACK: 'APPLE_TAG_FALLBACK',
            RETAG_ONLINE_METADATA: 'RETAG_ONLINE_METADATA'
        };
        for (const [field, key] of Object.entries(this.ruledSettings)) {
            const input = document.getElementById(`f_${field}`);
            if (!input) continue;
            const locked = lockedSettings.includes(key);
            input.value = settings[key] ?? '';
            input.disabled = locked;
            input.title = locked ? this.t('settings.lockedByEnv', { key }) : '';
            const group = input.closest('.form-group');
            const label = group?.querySelector('.settings-env-key');
            if (label) label.textContent = key;
            let note = group?.querySelector('.settings-locked-note');
            if (locked && group && !note) {
                note = document.createElement('div');
                note.className = 'settings-field-hint muted settings-locked-note';
                group.append(note);
            }
            if (note) {
                note.hidden = !locked;
                note.textContent = locked ? this.t('settings.lockedByEnv', { key }) : '';
            }
        }
    }

    ruledSettingsPayload() {
        return Object.fromEntries(Object.entries(this.ruledSettings || {})
            .map(([field, key]) => [key, document.getElementById(`f_${field}`)])
            .filter(([, input]) => input && !input.disabled)
            .map(([key, input]) => [key, input.value.trim()]));
    }

    syncAccessControls() {
        const mode = document.getElementById('f_GHARMONIZE_ACCESS_MODE')?.value || 'none';
        const enabled = !!document.getElementById('f_GHARMONIZE_TEMP_ACCESS_ENABLED')?.checked;
        const wrapper = document.getElementById('temporaryAccessSettings');
        const duration = document.getElementById('temporaryAccessDuration');
        if (wrapper) wrapper.hidden = mode !== 'admin';
        if (duration) duration.hidden = mode !== 'admin' || !enabled;
    }

    // Opens login only in the browser UI layer.
    openLoginOnly() {
        if (!this.isInitialized) this.initialize();

        this.loginOnly = true;

        this.modal.style.display = 'flex';
        this.modal.setAttribute('aria-hidden', 'false');
        this.modal.removeAttribute('inert');

        this.showLogin();
        requestAnimationFrame(() => document.getElementById('adminPass')?.focus());
    }

    // Opens open in the browser UI layer.
    open() {
        if (!this.isInitialized) this.initialize();

        this.modal.style.display = 'flex';
        this.modal.setAttribute('aria-hidden', 'false');
        this.modal.removeAttribute('inert');
        const token = localStorage.getItem(this.tokenKey);

        if (token) {
            this.showForm();
            this.loadSettings();
        } else {
            this.showLogin();
            requestAnimationFrame(() => document.getElementById('adminPass')?.focus());
        }
    }

    // Opens the dialog on one of its tabs (after signing in, if needed).
    openTab(tabId) {
        this.open();
        this.activateSettingsTab?.(tabId);
    }

    // Closes close in the browser UI layer.
    close() {
    if (this.modal) {
        this.modal.style.display = 'none';
        this.modal.setAttribute('aria-hidden', 'true');
        this.modal.setAttribute('inert', '');
    }
    document.getElementById('settingsBtn')?.focus();
    }

    // Shows login in the browser UI layer.
    showLogin() {
        document.getElementById('loginView').style.display = 'flex';
        document.getElementById('formView').style.display = 'none';
        document.getElementById('adminPass').value = '';
        document.getElementById('adminError').style.display = 'none';
    }

    // Shows form in the browser UI layer.
    showForm() {
        document.getElementById('loginView').style.display = 'none';
        document.getElementById('formView').style.display = 'block';
    }

    // Handles do login in the browser UI layer.
    async doLogin() {
        const password = document.getElementById('adminPass').value;
        const errEl = document.getElementById('adminError');
        const btn = document.getElementById('loginBtn');
        const passEl = document.getElementById('adminPass');

        if (errEl) {
            errEl.style.display = 'none';
            errEl.textContent = '';
        }

        if (!password) {
            if (errEl) {
                errEl.textContent = this.t('errors.emptyPassword', 'Please enter the password.');
                errEl.style.display = 'block';
            }
            passEl?.focus();
            return;
        }

        try {
            btn?.classList.add('btn-loading');
            btn && (btn.disabled = true);

            const r = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password })
            });

            if (!r.ok) {
                const e = await r.json().catch(() => ({}));
                const code = e?.error?.code;
                let msg =
                    (code === 'BAD_PASSWORD') ? this.t('errors.BAD_PASSWORD', 'Wrong password.') :
                    (code === 'NO_ADMIN_PASSWORD') ? this.t('errors.NO_ADMIN_PASSWORD', 'ADMIN_PASSWORD is not set on server.') :
                    (e?.error?.message || this.tt('errors.loginFailed', 'Login failed.'));
                throw new Error(msg);
            }

            const data = await r.json();

            localStorage.setItem(this.tokenKey, data.token);
            window.dispatchEvent(new CustomEvent('gharmonize:auth', {
                detail: { loggedIn: true }
            }));

            if (this.loginOnly) {
                this.loginOnly = false;
                this.close();
                return;
            }
            this.showForm();
            await this.loadSettings();

        } catch (e) {
            if (errEl) {
                errEl.textContent = String(e.message || 'Giriş hatası');
                errEl.style.display = 'block';
            }
            passEl?.classList.add('shake');
            setTimeout(() => passEl?.classList.remove('shake'), 350);
            passEl?.focus();
        } finally {
            btn?.classList.remove('btn-loading');
            btn && (btn.disabled = false);
        }
    }

    // Handles do logout in the browser UI layer.
    async doLogout() {
        try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
        localStorage.removeItem(this.tokenKey);
        this.triggerGlobalLogout();
        this.showLogin();
        requestAnimationFrame(() => document.getElementById('adminPass')?.focus());
    }

    // Handles trigger global logout in the browser UI layer.
    triggerGlobalLogout() {
        window.dispatchEvent(new CustomEvent('gharmonize:auth', {
            detail: { loggedIn: false }
        }));
        if (window.jobsPanelManager) {
            window.jobsPanelManager.goOffline();
        }
    }

    syncFfmpegChannelWarning() {
        const select = document.getElementById('f_GHARMONIZE_FFMPEG_CHANNEL');
        const warning = document.getElementById('ffmpegMasterWarning');
        if (warning) warning.hidden = select?.value !== 'master';
    }

    // Loads settings for the browser UI layer.
    async loadSettings() {
        const token = localStorage.getItem(this.tokenKey) || "";
        try {
            const r = await fetch('/api/settings', {
                headers: { 'Authorization': 'Bearer ' + token }
            });

            if (r.status === 401) {
                this.showLogin();
                return;
            }

            const data = await r.json();
            const s = data.settings || {};

            document.getElementById('f_SPOTIFY_CLIENT_ID').value = s.SPOTIFY_CLIENT_ID || '';
            document.getElementById('f_SPOTIFY_CLIENT_SECRET').value = '';
            document.getElementById('f_DEEZER_ARL').value = '';
            document.getElementById('f_SPOTIFY_DEBUG_MARKET').value = s.SPOTIFY_DEBUG_MARKET || '';
            document.getElementById('f_SPOTIFY_MARKET').value = s.SPOTIFY_MARKET || '';
            document.getElementById('f_SPOTIFY_FALLBACK_MARKETS').value = s.SPOTIFY_FALLBACK_MARKETS || '';
            document.getElementById('f_PREFER_SPOTIFY_TAGS').value = s.PREFER_SPOTIFY_TAGS || '1';
            document.getElementById('f_TITLE_CLEAN_PIPE').value = s.TITLE_CLEAN_PIPE || '1';
            document.getElementById('f_YTDLP_UA').value = s.YTDLP_UA || '';
            document.getElementById('f_CLEAN_SUFFIXES').value = s.CLEAN_SUFFIXES || 'topic,official';
            document.getElementById('f_CLEAN_PHRASES').value = s.CLEAN_PHRASES || 'official channel,Official Video';
            document.getElementById('f_CLEAN_PARENS').value = s.CLEAN_PARENS || 'official,topic';
            document.getElementById('f_YTDLP_COOKIES').value = s.YTDLP_COOKIES || '';
            document.getElementById('f_YTDLP_COOKIES_FROM_BROWSER').value = s.YTDLP_COOKIES_FROM_BROWSER || '';
            document.getElementById('f_YTDLP_EXTRA').value = s.YTDLP_EXTRA || '';
            document.getElementById('f_YT_STRIP_COOKIES').value = (typeof s.YT_STRIP_COOKIES !== 'undefined' && s.YT_STRIP_COOKIES !== null)
                ? String(s.YT_STRIP_COOKIES)
                : '0';
            document.getElementById('f_YT_DEFAULT_REGION').value = s.YT_DEFAULT_REGION || '';
            document.getElementById('f_YT_LANG').value = s.YT_LANG || 'en-US';
            document.getElementById('f_YTM_AUTH_USER').value = s.YTM_AUTH_USER || '';
            document.getElementById('f_YT_ACCEPT_LANGUAGE').value = s.YT_ACCEPT_LANGUAGE || '';
            document.getElementById('f_YT_FORCE_IPV4').value = (typeof s.YT_FORCE_IPV4 !== 'undefined' && s.YT_FORCE_IPV4 !== null) ? String(s.YT_FORCE_IPV4) : '1';
            document.getElementById('f_YT_403_WORKAROUNDS').value = (typeof s.YT_403_WORKAROUNDS !== 'undefined' && s.YT_403_WORKAROUNDS !== null) ? String(s.YT_403_WORKAROUNDS) : '1';
            document.getElementById('f_ENRICH_SPOTIFY_FOR_YT').value = s.ENRICH_SPOTIFY_FOR_YT || '1';
            document.getElementById('f_MEDIA_COMMENT').value = s.MEDIA_COMMENT || 'Gharmonize';
            document.getElementById('f_FFMPEG_BIN').value = s.FFMPEG_BIN || '';
            document.getElementById('f_MKVMERGE_BIN').value = s.MKVMERGE_BIN || '';
            document.getElementById('f_DENO_BIN').value = s.DENO_BIN || '';
            document.getElementById('f_GHARMONIZE_FFMPEG_CHANNEL').value = s.GHARMONIZE_FFMPEG_CHANNEL === 'master' ? 'master' : 'stable';
            this.syncFfmpegChannelWarning();
            document.getElementById('f_TRUST_PROXY').value = s.TRUST_PROXY || '0';
            document.getElementById('f_YTDLP_BIN').value = s.YTDLP_BIN || '';
            document.getElementById('f_UPLOAD_MAX_BYTES').value = s.UPLOAD_MAX_BYTES || '';
            document.getElementById('f_FRONTEND_UI').value = ['ytlive', 'player'].includes(s.FRONTEND_UI) ? s.FRONTEND_UI : 'classic';
            this.applyServerHost(s.GHARMONIZE_HOST, data.serverHost);
            this.applyRuledSettings(s, data);
            document.getElementById('f_GHARMONIZE_ACCESS_MODE').value = s.GHARMONIZE_ACCESS_MODE === 'admin' ? 'admin' : 'none';
            document.getElementById('f_GHARMONIZE_TEMP_ACCESS_ENABLED').checked = String(s.GHARMONIZE_TEMP_ACCESS_ENABLED || '0') === '1';
            document.getElementById('f_GHARMONIZE_TEMP_ACCESS_HOURS').value = s.GHARMONIZE_TEMP_ACCESS_HOURS || '1';
            document.getElementById('f_GHARMONIZE_TEMP_ACCESS_DAYS').value = s.GHARMONIZE_TEMP_ACCESS_DAYS || '0';
            document.getElementById('f_GHARMONIZE_TEMP_ACCESS_MONTHS').value = s.GHARMONIZE_TEMP_ACCESS_MONTHS || '0';
            document.getElementById('f_GHARMONIZE_TEMP_ACCESS_YEARS').value = s.GHARMONIZE_TEMP_ACCESS_YEARS || '0';
            this.syncAccessControls();
            {
                const remoteMode = ['tunnel', 'tailscale', 'any'].includes(s.GHARMONIZE_PLAYER_REMOTE_ACCESS) ? s.GHARMONIZE_PLAYER_REMOTE_ACCESS : 'off';
                document.getElementById('f_GHARMONIZE_PLAYER_ENABLED').checked = String(s.GHARMONIZE_PLAYER_ENABLED || '0') === '1';
                document.getElementById('f_PLAYER_REMOTE_ALLOW').checked = remoteMode !== 'off';
                document.getElementById('f_GHARMONIZE_PLAYER_REMOTE_ACCESS').value = remoteMode === 'off' ? 'tunnel' : remoteMode;
                document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_MODE').value = s.GHARMONIZE_PLAYER_TUNNEL_MODE === 'token' ? 'token' : 'quick';
                document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_TOKEN').value = s.GHARMONIZE_PLAYER_TUNNEL_TOKEN || '';
                document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_URL').value = s.GHARMONIZE_PLAYER_TUNNEL_URL || '';
                document.getElementById('f_GHARMONIZE_PLAYER_LISTEN').checked = String(s.GHARMONIZE_PLAYER_LISTEN || '0') === '1';
                document.getElementById('f_GHARMONIZE_PLAYER_PORT').value = s.GHARMONIZE_PLAYER_PORT || '5175';
                this.syncPlayerControls();
            }
            document.getElementById('f_YOUTUBE_QUICK_ADD_LIMIT').value = s.YOUTUBE_QUICK_ADD_LIMIT || '25';
            document.getElementById('f_YTLIVE_MUSIC_TITLE').value = s.YTLIVE_MUSIC_TITLE || '';
            document.getElementById('f_YTLIVE_MUSIC_SUBTITLE').value = s.YTLIVE_MUSIC_SUBTITLE || '';
            document.getElementById('f_TRACK_EXTRACTOR_SHELL_INTEGRATION').value = (typeof s.TRACK_EXTRACTOR_SHELL_INTEGRATION !== 'undefined' && s.TRACK_EXTRACTOR_SHELL_INTEGRATION !== null && s.TRACK_EXTRACTOR_SHELL_INTEGRATION !== '')
                ? String(s.TRACK_EXTRACTOR_SHELL_INTEGRATION)
                : '1';
            document.getElementById('f_PREVIEW_MAX_ENTRIES').value = s.PREVIEW_MAX_ENTRIES || '1000';
            document.getElementById('f_AUTOMIX_ALL_TIMEOUT_MS').value = s.AUTOMIX_ALL_TIMEOUT_MS || '60000';
            document.getElementById('f_AUTOMIX_PAGE_TIMEOUT_MS').value = s.AUTOMIX_PAGE_TIMEOUT_MS || '60000';
            document.getElementById('f_PLAYLIST_ALL_TIMEOUT_MS').value = s.PLAYLIST_ALL_TIMEOUT_MS || '45000';
            document.getElementById('f_PLAYLIST_PAGE_TIMEOUT_MS').value = s.PLAYLIST_PAGE_TIMEOUT_MS || '45000';
            document.getElementById('f_PLAYLIST_META_TIMEOUT_MS').value = s.PLAYLIST_META_TIMEOUT_MS || '15000';
            document.getElementById('f_PLAYLIST_META_FALLBACK_TIMEOUT_MS').value = s.PLAYLIST_META_FALLBACK_TIMEOUT_MS || '15000';
            document.getElementById('f_YT_UI_FORCE_COOKIES').value = s.YT_UI_FORCE_COOKIES || '1';
            document.getElementById('f_YT_SEARCH_RESULTS').value = s.YT_SEARCH_RESULTS || '3';
            document.getElementById('f_YT_SEARCH_TIMEOUT_MS').value = s.YT_SEARCH_TIMEOUT_MS || '25000';
            document.getElementById('f_YT_SEARCH_STAGGER_MS').value = s.YT_SEARCH_STAGGER_MS || '180';
            document.getElementById('f_YOUTUBE_HOURLY_BUDGET').value = s.YOUTUBE_HOURLY_BUDGET || '0';
            document.getElementById('f_HOMEPAGE_WIDGET_KEY').value = s.HOMEPAGE_WIDGET_KEY || '';

        } catch (e) {
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t('settings.errorLoading', 'Failed to load settings.') + ': ' + e.message,
                type: 'danger'
            });
        }
    }

    // Persists settings for the browser UI layer.
    async saveSettings() {
        const token = localStorage.getItem(this.tokenKey) || "";
        const payload = {
            settings: {
                SPOTIFY_CLIENT_ID: document.getElementById('f_SPOTIFY_CLIENT_ID').value.trim(),
                SPOTIFY_CLIENT_SECRET: document.getElementById('f_SPOTIFY_CLIENT_SECRET').value.trim(),
                DEEZER_ARL: document.getElementById('f_DEEZER_ARL').value.trim(),
                SPOTIFY_DEBUG_MARKET: document.getElementById('f_SPOTIFY_DEBUG_MARKET').value.trim(),
                SPOTIFY_MARKET: document.getElementById('f_SPOTIFY_MARKET').value.trim(),
                SPOTIFY_FALLBACK_MARKETS: document.getElementById('f_SPOTIFY_FALLBACK_MARKETS').value.trim(),
                PREFER_SPOTIFY_TAGS: document.getElementById('f_PREFER_SPOTIFY_TAGS').value,
                TITLE_CLEAN_PIPE: document.getElementById('f_TITLE_CLEAN_PIPE').value,
                CLEAN_SUFFIXES: document.getElementById('f_CLEAN_SUFFIXES').value,
                CLEAN_PHRASES: document.getElementById('f_CLEAN_PHRASES').value,
                CLEAN_PARENS: document.getElementById('f_CLEAN_PARENS').value,
                YTDLP_UA: document.getElementById('f_YTDLP_UA').value,
                YTDLP_COOKIES: document.getElementById('f_YTDLP_COOKIES').value,
                YTDLP_COOKIES_FROM_BROWSER: document.getElementById('f_YTDLP_COOKIES_FROM_BROWSER').value,
                YTDLP_EXTRA: document.getElementById('f_YTDLP_EXTRA').value,
                YT_STRIP_COOKIES: document.getElementById('f_YT_STRIP_COOKIES').value,
                YT_DEFAULT_REGION: document.getElementById('f_YT_DEFAULT_REGION').value.trim(),
                YT_LANG: document.getElementById('f_YT_LANG').value.trim(),
                YTM_AUTH_USER: document.getElementById('f_YTM_AUTH_USER').value.trim(),
                YT_ACCEPT_LANGUAGE: document.getElementById('f_YT_ACCEPT_LANGUAGE').value.trim(),
                YT_FORCE_IPV4: document.getElementById('f_YT_FORCE_IPV4').value,
                YT_403_WORKAROUNDS: document.getElementById('f_YT_403_WORKAROUNDS').value,
                ENRICH_SPOTIFY_FOR_YT: document.getElementById('f_ENRICH_SPOTIFY_FOR_YT').value,
                MEDIA_COMMENT: document.getElementById('f_MEDIA_COMMENT').value.trim(),
                YTDLP_BIN: document.getElementById('f_YTDLP_BIN').value.trim(),
                FFMPEG_BIN: document.getElementById('f_FFMPEG_BIN').value.trim(),
                MKVMERGE_BIN: document.getElementById('f_MKVMERGE_BIN').value.trim(),
                DENO_BIN: document.getElementById('f_DENO_BIN').value.trim(),
                GHARMONIZE_FFMPEG_CHANNEL: document.getElementById('f_GHARMONIZE_FFMPEG_CHANNEL').value,
                TRUST_PROXY: document.getElementById('f_TRUST_PROXY').value,
                UPLOAD_MAX_BYTES: document.getElementById('f_UPLOAD_MAX_BYTES').value.trim(),
                FRONTEND_UI: document.getElementById('f_FRONTEND_UI').value,
                GHARMONIZE_HOST: document.getElementById('f_GHARMONIZE_HOST').value,
                GHARMONIZE_ACCESS_MODE: document.getElementById('f_GHARMONIZE_ACCESS_MODE').value,
                GHARMONIZE_TEMP_ACCESS_ENABLED: document.getElementById('f_GHARMONIZE_ACCESS_MODE').value === 'admin' && document.getElementById('f_GHARMONIZE_TEMP_ACCESS_ENABLED').checked ? '1' : '0',
                GHARMONIZE_TEMP_ACCESS_HOURS: document.getElementById('f_GHARMONIZE_TEMP_ACCESS_HOURS').value.trim() || '0',
                GHARMONIZE_TEMP_ACCESS_DAYS: document.getElementById('f_GHARMONIZE_TEMP_ACCESS_DAYS').value.trim() || '0',
                GHARMONIZE_TEMP_ACCESS_MONTHS: document.getElementById('f_GHARMONIZE_TEMP_ACCESS_MONTHS').value.trim() || '0',
                GHARMONIZE_TEMP_ACCESS_YEARS: document.getElementById('f_GHARMONIZE_TEMP_ACCESS_YEARS').value.trim() || '0',
                GHARMONIZE_PLAYER_ENABLED: document.getElementById('f_GHARMONIZE_PLAYER_ENABLED').checked ? '1' : '0',
                GHARMONIZE_PLAYER_REMOTE_ACCESS: document.getElementById('f_PLAYER_REMOTE_ALLOW').checked
                    ? document.getElementById('f_GHARMONIZE_PLAYER_REMOTE_ACCESS').value
                    : 'off',
                GHARMONIZE_PLAYER_LISTEN: document.getElementById('f_GHARMONIZE_PLAYER_LISTEN').checked ? '1' : '0',
                GHARMONIZE_PLAYER_TUNNEL_MODE: document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_MODE').value,
                GHARMONIZE_PLAYER_TUNNEL_TOKEN: document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_TOKEN').value.trim(),
                GHARMONIZE_PLAYER_TUNNEL_URL: document.getElementById('f_GHARMONIZE_PLAYER_TUNNEL_URL').value.trim(),
                GHARMONIZE_PLAYER_PORT: document.getElementById('f_GHARMONIZE_PLAYER_PORT').value.trim() || '5175',
                YOUTUBE_QUICK_ADD_LIMIT: document.getElementById('f_YOUTUBE_QUICK_ADD_LIMIT').value.trim(),
                YTLIVE_MUSIC_TITLE: document.getElementById('f_YTLIVE_MUSIC_TITLE').value.trim(),
                YTLIVE_MUSIC_SUBTITLE: document.getElementById('f_YTLIVE_MUSIC_SUBTITLE').value.trim(),
                TRACK_EXTRACTOR_SHELL_INTEGRATION: document.getElementById('f_TRACK_EXTRACTOR_SHELL_INTEGRATION').value,
                PREVIEW_MAX_ENTRIES: document.getElementById('f_PREVIEW_MAX_ENTRIES').value.trim(),
                AUTOMIX_ALL_TIMEOUT_MS: document.getElementById('f_AUTOMIX_ALL_TIMEOUT_MS').value.trim(),
                AUTOMIX_PAGE_TIMEOUT_MS: document.getElementById('f_AUTOMIX_PAGE_TIMEOUT_MS').value.trim(),
                PLAYLIST_ALL_TIMEOUT_MS: document.getElementById('f_PLAYLIST_ALL_TIMEOUT_MS').value.trim(),
                PLAYLIST_PAGE_TIMEOUT_MS: document.getElementById('f_PLAYLIST_PAGE_TIMEOUT_MS').value.trim(),
                PLAYLIST_META_TIMEOUT_MS: document.getElementById('f_PLAYLIST_META_TIMEOUT_MS').value.trim(),
                PLAYLIST_META_FALLBACK_TIMEOUT_MS: document.getElementById('f_PLAYLIST_META_FALLBACK_TIMEOUT_MS').value.trim(),
                YT_UI_FORCE_COOKIES: document.getElementById('f_YT_UI_FORCE_COOKIES').value,
                YT_SEARCH_RESULTS: document.getElementById('f_YT_SEARCH_RESULTS').value.trim(),
                YT_SEARCH_TIMEOUT_MS: document.getElementById('f_YT_SEARCH_TIMEOUT_MS').value.trim(),
                YT_SEARCH_STAGGER_MS: document.getElementById('f_YT_SEARCH_STAGGER_MS').value.trim(),
                YOUTUBE_HOURLY_BUDGET: document.getElementById('f_YOUTUBE_HOURLY_BUDGET').value.trim(),
                HOMEPAGE_WIDGET_KEY: document.getElementById('f_HOMEPAGE_WIDGET_KEY').value.trim(),
                ...this.ruledSettingsPayload(),
            }
        };

        // New tool paths are started once before saving; that can take a while.
        const btn = document.getElementById('saveBtn');
        try {
            btn?.classList.add('btn-loading');
            if (btn) btn.disabled = true;
            const r = await fetch('/api/settings', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + token
                },
                body: JSON.stringify(payload)
            });

            if (r.status === 401) {
                this.showLogin();
                return;
            }

            if (!r.ok) {
                const e = await r.json().catch(() => ({}));
                const key = `errors.${e?.error?.code}`;
                const text = e?.error?.tool ? this.t(key, { tool: e.error.tool }) : key;
                throw new Error((text !== key && text) || e?.error?.message || this.t('errors.saveFailed'));
            }

            const saved = await r.json().catch(() => ({}));
            if (saved.toolsRecheck) window.dispatchEvent(new CustomEvent('gharmonize:binaries-refresh-started'));
            await window.app?.reloadUiConfig?.();
            window.dispatchEvent(new CustomEvent('gharmonize:access-config-changed'));
            window.dispatchEvent(new CustomEvent('gharmonize:player-toggle'));

            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t(saved.toolsRecheck ? 'settings.savedToolPaths' : 'settings.saved', 'Settings saved.'),
                type: 'success'
            });
        } catch (e) {
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t('settings.errorSaving', 'Failed to save settings.') + ': ' + e.message,
                type: 'danger'
            });
        } finally {
            btn?.classList.remove('btn-loading');
            if (btn) btn.disabled = false;
        }
    }

    // Handles change password in the browser UI layer.
    async changePassword() {
        const token = localStorage.getItem(this.tokenKey) || "";
        const oldPassword = document.getElementById('f_ADMIN_OLD').value;
        const newPassword = document.getElementById('f_ADMIN_NEW').value;
        const newPassword2 = document.getElementById('f_ADMIN_NEW2').value;

        if (!oldPassword || !newPassword || !newPassword2) {
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t('settings.errors.fieldsRequired') || 'All fields are required.',
                type: 'warning'
            });
            return;
        }

        if (newPassword !== newPassword2) {
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t('settings.errors.passwordMismatch') || 'Passwords do not match',
                type: 'warning'
            });
            return;
        }

        if (String(newPassword).length < 8 || !/[A-Z]/.test(newPassword) || !/[0-9]/.test(newPassword) || !/[A-Za-z]/.test(newPassword)) {
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t('settings.errors.passwordTooShort') || 'Password must be at least 8 characters and contain at least one letter, one uppercase letter, and one number.',
                type: 'warning'
            });
            return;
        }

        try {
            const r = await fetch('/api/auth/change-password', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + token
                },
                body: JSON.stringify({ oldPassword, newPassword, newPassword2 })
            });

            if (!r.ok) {
                const e = await r.json().catch(() => ({}));
                const code = e?.error?.code;
                const map = {
                    BAD_PASSWORD: 'errors.BAD_PASSWORD2',
                    PASSWORD_MISMATCH: 'errors.PASSWORD_MISMATCH',
                    PASSWORD_TOO_SHORT: 'errors.PASSWORD_TOO_SHORT',
                    PASSWORD_POLICY: 'errors.PASSWORD_TOO_SHORT',
                    FIELDS_REQUIRED: 'errors.FIELDS_REQUIRED',
                    PASSWORD_SAVE_FAILED: 'errors.PASSWORD_SAVE_FAILED',
                    UNAUTHORIZED: 'errors.UNAUTHORIZED'
                };
                const key = map[code] || 'errors.changePasswordFailed';
                const msg = this.t(key) || (e?.error?.message || 'Password change failed');
                throw new Error(msg);
            }

            const data = await r.json();
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: this.t('settings.passwordChanged') || 'Password updated. Please log in again.',
                type: 'success'
            });

            if (data.logout) {
                localStorage.removeItem(this.tokenKey);
                window.dispatchEvent(new CustomEvent('gharmonize:auth', { detail: { loggedIn: false } }));
                document.getElementById('f_ADMIN_OLD').value = '';
                document.getElementById('f_ADMIN_NEW').value = '';
                document.getElementById('f_ADMIN_NEW2').value = '';
                this.showLogin();
            }
        } catch (e) {
            modalManager.showAlert({
                title: this.t('settings.title') || 'Ayarlar',
                message: String(e.message || this.t('errors.changePasswordFailed', 'Password change failed.')),
                type: 'danger'
            });
        }
    }

    // Generates homepage widget key for the browser UI layer.
    async generateHomepageWidgetKey() {
        const token = localStorage.getItem(this.tokenKey) || "";
        const btn = document.getElementById('genWidgetKeyBtn');
        try {
            btn?.classList.add('btn-loading');
            btn && (btn.disabled = true);

            const r = await fetch('/api/settings/homepage-widget-key', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            },
            body: JSON.stringify({ rotate: true, reveal: true })
            });

            if (r.status === 401) {
            this.showLogin();
            return;
            }
            if (!r.ok) {
            const e = await r.json().catch(() => ({}));
            throw new Error(e?.error?.message || this.tt('settings.homepageWidgetKey.rotateFailed', 'Failed to generate the key.'));
            }

            const data = await r.json();
            const key = data?.key;
            const el = document.getElementById('f_HOMEPAGE_WIDGET_KEY');
            if (el) {
            el.type = 'password';
            el.value = '••••••••';
            }
            const eyeBtn = document.getElementById('toggleWidgetKeyBtn');
            if (eyeBtn) eyeBtn.textContent = '👁️';
            if (key && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(key);
            this.showNotification(this.t('settings.homepageWidgetKey.rotatedAndCopied'), 'success');
            } else {
            this.showNotification(this.t('settings.homepageWidgetKey.rotated'), 'success');
            }

        } catch (e) {
            this.showNotification(String(e.message || this.t('settings.homepageWidgetKey.rotateFailed')), 'error');
        } finally {
            btn?.classList.remove('btn-loading');
            btn && (btn.disabled = false);
        }
    }

    // Handles toggle homepage widget key visibility in the browser UI layer.
    async toggleHomepageWidgetKeyVisibility() {
      const el = document.getElementById('f_HOMEPAGE_WIDGET_KEY');
      const btn = document.getElementById('toggleWidgetKeyBtn');
      const token = localStorage.getItem(this.tokenKey) || "";
      if (!el) return;

      const wantsShow = (el.type === 'password');
      if (wantsShow) {
        const cur = (el.value || '').trim();
        if (!cur || cur === '••••••••') {
          try {
            btn?.classList.add('btn-loading');
            btn && (btn.disabled = true);

            const r = await fetch('/api/settings/homepage-widget-key', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
              },
              body: JSON.stringify({ rotate: false, reveal: true })
            });

            if (r.status === 401) {
              this.showLogin();
              return;
            }
            if (!r.ok) {
              const e = await r.json().catch(() => ({}));
              throw new Error(e?.error?.message || this.t('settings.homepageWidgetKey.fetchFailed'));
            }

            const data = await r.json();
            const key = (data?.key || '').trim();
            if (!key) {
              this.showNotification(this.t('settings.homepageWidgetKey.noKeyExists'), 'error');
              return;
            }

            el.value = key;
          } catch (e) {
            this.showNotification(String(e.message || this.t('settings.homepageWidgetKey.fetchFailed')), 'error');
            return;
          } finally {
            btn?.classList.remove('btn-loading');
            btn && (btn.disabled = false);
          }
        }

        el.type = 'text';
        if (btn) btn.textContent = '🙈';
        return;
      }

      el.type = 'password';
      el.value = '••••••••';
      if (btn) btn.textContent = '👁️';
    }

        // Handles copy homepage widget key in the browser UI layer.
        async copyHomepageWidgetKey() {
        const token = localStorage.getItem(this.tokenKey) || "";
        const btn = document.getElementById('copyWidgetKeyBtn');

        try {
            btn?.classList.add('btn-loading');
            btn && (btn.disabled = true);

            const el = document.getElementById('f_HOMEPAGE_WIDGET_KEY');
            const currentVal = (el?.value || '').trim();

            let keyToCopy = null;
            if (currentVal && currentVal !== '••••••••') {
            keyToCopy = currentVal;
            } else {
            const r = await fetch('/api/settings/homepage-widget-key', {
                method: 'POST',
                headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
                },
                body: JSON.stringify({ rotate: false, reveal: true })
            });

            if (r.status === 401) {
                this.showLogin();
                return;
            }
            if (!r.ok) {
                const e = await r.json().catch(() => ({}));
                throw new Error(e?.error?.message || this.t('settings.homepageWidgetKey.fetchFailed'));
            }

            const data = await r.json();
            keyToCopy = data?.key || null;
            }

            if (!keyToCopy) {
            this.showNotification(this.t('settings.homepageWidgetKey.noKeyToCopy'), 'error');
            return;
            }

            if (!navigator.clipboard?.writeText) {
            const tmp = document.createElement('textarea');
            tmp.value = keyToCopy;
            tmp.style.position = 'fixed';
            tmp.style.left = '-9999px';
            document.body.appendChild(tmp);
            tmp.select();
            document.execCommand('copy');
            document.body.removeChild(tmp);
            this.showNotification(this.t('settings.homepageWidgetKey.copied'), 'success');
            return;
            }

            await navigator.clipboard.writeText(keyToCopy);
            this.showNotification(this.t('settings.homepageWidgetKey.copied'), 'success');

        } catch (e) {
            this.showNotification(String(e.message || this.t('settings.homepageWidgetKey.copyFailed')), 'error');
        } finally {
            btn?.classList.remove('btn-loading');
            btn && (btn.disabled = false);
        }
    }

    // Updates tabs used for the browser UI layer.
    setupTabs() {
    const root = this.modal;
    if (!root) return;

    const tabs = Array.from(root.querySelectorAll('.settings-tab'));
    const panels = Array.from(root.querySelectorAll('.settings-panel'));

    // Handles activate in the browser UI layer.
    const activate = (tabId) => {
        for (const t of tabs) {
        const on = t.dataset.tab === tabId;
        t.classList.toggle('is-active', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        for (const p of panels) {
        const on = p.id === tabId;
        p.classList.toggle('is-active', on);
        p.style.display = on ? 'block' : 'none';
        }
    };

    panels.forEach(p => (p.style.display = 'none'));
    let current = 'tab-general';
    const show = (tabId) => { current = tabId; activate(tabId); };
    show(current);

    const search = root.querySelector('#settingsSearch');
    const empty = root.querySelector('.settings-search__empty');
    const clearSearch = () => {
        if (!search) return;
        search.value = '';
        root.classList.remove('is-searching');
        root.querySelectorAll('.form-group.is-filtered-out').forEach((g) => g.classList.remove('is-filtered-out'));
        if (empty) empty.hidden = true;
    };
    tabs.forEach(t => {
        t.addEventListener('click', () => { clearSearch(); show(t.dataset.tab); });
    });

    // Search filters all sections at once (labels, descriptions and ENV names).
    // Locale-independent folding: a Turkish locale would turn "COOKIES" into
    // "cookıes"; accents are ignored too ("cerez" finds "Çerez").
    const fold = (text) => String(text || '').toLowerCase().replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    search?.addEventListener('input', () => {
        const q = fold(search.value.trim());
        if (!q) { clearSearch(); show(current); return; }
        root.classList.add('is-searching');
        let hits = 0;
        for (const p of panels) {
            let any = false;
            p.querySelectorAll('.form-group').forEach((g) => {
                const match = fold(g.textContent).includes(q)
                    || [...g.querySelectorAll('[id^="f_"]')].some((el) => fold(el.id.slice(2)).includes(q));
                g.classList.toggle('is-filtered-out', !match);
                if (match) any = true;
            });
            p.style.display = any ? 'block' : 'none';
            if (any) hits += 1;
        }
        for (const t of tabs) {
            t.classList.remove('is-active');
            t.setAttribute('aria-selected', 'false');
        }
        if (empty) empty.hidden = hits > 0;
    });
    search?.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && search.value) { e.stopPropagation(); clearSearch(); show(current); }
    });

    this.activateSettingsTab = show;
    }

    // Handles t in the browser UI layer.
    t(key, vars) {
        return (window.i18n?.t?.(key, vars)) ?? key;
    }
}

export const settingsManager = new SettingsManager();
