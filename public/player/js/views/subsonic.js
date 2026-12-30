// Other music apps (Subsonic): the account card with the app password, and the
// admin's switch.

import { get, post, del } from '../api.js'
import { h, t, clear, toggle, toast, toastError, confirmDialog, fmtRelative } from '../dom.js'
import { copyButton } from '../components.js'

const button = (text, onclick, kind = 'outline') => h('button', { type: 'button', class: `btn btn--${kind} btn--sm`, text, onclick })
const field = (label, ...values) => h('div', { class: 'stack stack--narrow' }, h('span', { class: 'muted small', text: label }), values.map((value) => h('div', { class: 'cmd' }, h('code', { text: value }), copyButton(value))))

/** Null while the admin has not switched it on. */
export async function subsonicCard({ card, settingRow }) {
  let state
  try { state = await get('/subsonic') } catch { return null }
  if (!state.enabled) return null
  const connect = await get('/connect').catch(() => ({ addresses: [] }))
  const addresses = connect.addresses.filter((a) => !a.blocked).map((a) => a.url)
  const box = h('div', { class: 'stack' })

  const act = (change) => async (e) => {
    const btn = e.currentTarget
    btn.disabled = true
    try { paint(await change()) } catch (error) { toastError(error); btn.disabled = false }
  }
  const ask = (action, change) => async (e) => {
    const btn = e.currentTarget
    if (!await confirmDialog({ title: action, message: t('player.subsonic.confirm'), confirmLabel: action, danger: true })) return
    await act(change)({ currentTarget: btn })
  }

  function paint(s) {
    const hint = !s.active ? t('player.subsonic.none')
      : s.lastUsedAt ? [t('player.account.lastUsed', { when: fmtRelative(s.lastUsedAt) }), s.client].filter(Boolean).join(' · ')
        : t('player.subsonic.unused')
    const create = () => post('/subsonic')
    const controls = s.active
      ? [button(t('player.subsonic.renew'), ask(t('player.subsonic.renew'), create)), button(t('player.subsonic.remove'), ask(t('player.subsonic.remove'), () => del('/subsonic')), 'ghost')]
      : [button(t('player.subsonic.create'), act(create), 'primary')]
    clear(box).append(settingRow(t('player.subsonic.password'), hint, h('div', { class: 'inline' }, controls)))
    if (s.password) {
      box.append(field(t('player.subsonic.password'), s.password), h('p', { class: 'muted small', text: t('player.subsonic.once') }))
      toast(t('player.subsonic.created'), { type: 'success' })
    }
    if (s.active) box.append(field(t('player.subsonic.username'), s.username), field(t('player.subsonic.server'), ...(addresses.length ? addresses : [location.origin])))
  }
  paint(state)
  return card(t('player.subsonic.title'), h('p', { class: 'muted', text: t('player.subsonic.hint') }), box)
}

export const subsonicAdminSection = ({ card, settingRow, saveConfig, config }) => card(t('player.admin.subsonic'), t('player.admin.subsonicHint'),
  settingRow(t('player.admin.subsonicEnabled'), null, toggle(config.subsonicEnabled, (v) => saveConfig({ subsonicEnabled: v }))))
