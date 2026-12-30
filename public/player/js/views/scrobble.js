// Last.fm / ListenBrainz: the account card, and the admin's switch and key.

import { get, post, put, del } from '../api.js'
import { h, t, clear, toggle, toast, toastError, confirmDialog, fmtNumber } from '../dom.js'

const NAMES = { listenbrainz: 'ListenBrainz', lastfm: 'Last.fm' }
const LISTENBRAINZ_SETTINGS = 'https://listenbrainz.org/settings/'

// Hidden like a password, but no password field: browsers fill the sign-in of
// this site into those and ignore autocomplete="off".
const secretInput = (attrs) => h('input', { class: 'input input--secret', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'data-1p-ignore': '', 'data-lpignore': 'true', 'data-bwignore': '', ...attrs })
const button = (text, onclick, kind = 'outline') => h('button', { type: 'button', class: `btn btn--${kind} btn--sm`, text, onclick })
const siteLink = (service, href) => h('a', { class: 'btn btn--outline btn--sm', href, target: '_blank', rel: 'noopener noreferrer', text: t('player.scrobble.openSite', { name: NAMES[service] }) })

/** Null while the admin has not switched it on. */
export async function scrobbleCard({ card, settingRow }) {
  let state
  try { state = await get('/scrobble') } catch { return null }
  if (!state.enabled) return null
  const rows = h('div', { class: 'stack' })

  // Runs a change, shows the new state, and keeps the button from being pressed twice.
  const act = (change, message = null) => async (e) => {
    const btn = e?.submitter || e?.currentTarget
    e?.preventDefault?.()
    if (btn) btn.disabled = true
    try {
      paint(await change())
      if (message) toast(message, { type: 'success' })
    } catch (error) { toastError(error); if (btn) btn.disabled = false }
  }

  function connectListenBrainz(slot) {
    const token = secretInput({ required: true, maxlength: 100, placeholder: t('player.scrobble.token'), 'aria-label': t('player.scrobble.token') })
    const form = h('form', { class: 'stack stack--narrow' },
      h('p', { class: 'muted small', text: t('player.scrobble.tokenHint') }), token,
      h('div', { class: 'row-actions' }, siteLink('listenbrainz', LISTENBRAINZ_SETTINGS), h('button', { type: 'submit', class: 'btn btn--primary btn--sm', text: t('player.scrobble.connect') })))
    form.addEventListener('submit', act(() => put('/scrobble/listenbrainz', { token: token.value }), t('player.scrobble.connected')))
    clear(slot).append(form)
    token.focus()
  }

  async function connectLastfm(slot, btn) {
    btn.disabled = true
    try {
      const { url } = await post('/scrobble/lastfm/start')
      clear(slot).append(h('div', { class: 'stack stack--narrow' },
        h('p', { class: 'muted small', text: t('player.scrobble.lastfmSteps') }),
        h('div', { class: 'row-actions' }, siteLink('lastfm', url), button(t('player.scrobble.finish'), act(() => post('/scrobble/lastfm/finish'), t('player.scrobble.connected')), 'primary'))))
    } catch (error) { toastError(error); btn.disabled = false }
  }

  function row(s) {
    const slot = h('div')
    const connect = button(t('player.scrobble.connect'), (e) => (s.service === 'lastfm' ? connectLastfm(slot, e.currentTarget) : connectListenBrainz(slot)))
    const disconnect = button(t('player.scrobble.disconnect'), async (e) => {
      const btn = e.currentTarget
      if (!await confirmDialog({ title: t('player.scrobble.disconnect'), message: t('player.scrobble.disconnectConfirm', { name: s.username }), confirmLabel: t('player.scrobble.disconnect'), danger: true })) return
      await act(() => del(`/scrobble/${s.service}`))({ currentTarget: btn })
    }, 'ghost')
    const hint = s.error ? t('player.scrobble.reconnect')
      : s.connected ? [t('player.scrobble.connectedAs', { name: s.username }), s.waiting && t('player.scrobble.waiting', { n: fmtNumber(s.waiting) })].filter(Boolean).join(' · ')
        : s.available ? null : t('player.scrobble.notSetUp')
    const controls = h('div', { class: 'inline' }, s.available && (!s.connected || s.error) ? connect : null, s.connected ? disconnect : null)
    return h('div', {}, settingRow(NAMES[s.service], hint, controls), slot)
  }

  function paint(next) {
    clear(rows).append(...next.services.map(row))
  }
  paint(state)
  return card(t('player.scrobble.title'), h('p', { class: 'muted', text: t('player.scrobble.hint') }), rows)
}

export function scrobbleAdminSection({ card, settingRow, saveConfig, config, lastfm }) {
  const key = h('input', { class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: 64, value: lastfm?.apiKey || '', placeholder: t('player.admin.lastfmKey'), 'aria-label': t('player.admin.lastfmKey') })
  const secret = secretInput({ maxlength: 64, placeholder: lastfm?.hasSecret ? '••••••••' : t('player.admin.lastfmSecret'), 'aria-label': t('player.admin.lastfmSecret') })
  const save = h('button', { type: 'submit', class: 'btn btn--outline btn--sm', text: t('player.common.save') })
  const form = h('form', { class: 'stack stack--narrow' }, key, secret, h('div', { class: 'row-actions' }, save))
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    save.disabled = true
    try {
      const saved = await put('/admin/lastfm', { apiKey: key.value, secret: secret.value })
      secret.value = ''
      secret.placeholder = saved.hasSecret ? '••••••••' : t('player.admin.lastfmSecret')
      toast(t('player.admin.lastfmSaved'), { type: 'success' })
    } catch (error) { toastError(error) }
    save.disabled = false
  })
  const services = h('div', { hidden: !config.scrobblingEnabled },
    settingRow(NAMES.listenbrainz, t('player.admin.listenbrainzHint'), h('a', { class: 'btn btn--outline btn--sm', href: '#/account', text: t('player.admin.openAccount') })),
    settingRow(t('player.admin.lastfmKey'), t('player.admin.lastfmKeyHint'), form))
  return card(t('player.admin.scrobbling'), t('player.admin.scrobblingHint'),
    settingRow(t('player.admin.scrobblingEnabled'), null, toggle(config.scrobblingEnabled, async (v) => { const saved = await saveConfig({ scrobblingEnabled: v }); if (saved) services.hidden = !saved.scrobblingEnabled })),
    services)
}
