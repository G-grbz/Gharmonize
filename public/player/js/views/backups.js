// Administration → Server: backups of the player data (accounts, playlists,
// history, settings) with download, upload and restore.

import { get, post, del, api, absoluteUrl } from '../api.js'
import { h, t, icon, iconButton, clear, toast, toastError, confirmDialog, fmtBytes, fmtNumber } from '../dom.js'

const KEEP = [0, 3, 7, 14, 30]
const dateText = (ts) => new Date(ts).toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The player restarts with the restored data; the page is loaded again once
// it answers (accounts, libraries and settings may all be different).
async function reloadAfterRestart() {
  for (let i = 0; i < 60; i += 1) {
    await wait(1500)
    try { if ((await get('/status')).enabled) break } catch {}
  }
  window.location.reload()
}

async function restore(info) {
  const accepted = await confirmDialog({
    title: t('player.backup.restore'),
    message: t('player.backup.restoreConfirm', { date: dateText(info.createdAt), users: fmtNumber(info.users), playlists: fmtNumber(info.playlists), tracks: fmtNumber(info.tracks), plays: fmtNumber(info.plays) }),
    confirmLabel: t('player.backup.restore'),
    danger: true
  })
  if (!accepted) return
  await post(`/admin/backups/${encodeURIComponent(info.name)}/restore`)
  toast(t('player.backup.restoring'), { timeout: 60_000 })
  await reloadAfterRestart()
}

export function backupSection({ card, settingRow, saveConfig }) {
  const list = h('div', { class: 'lib-list' })
  const keep = h('select', { class: 'select', 'aria-label': t('player.backup.keep') })
  keep.addEventListener('change', () => saveConfig({ backupKeep: Number(keep.value) }))

  // One action at a time; errors are shown and the button works again.
  const run = (button, action) => async () => {
    button.disabled = true
    try { await action() } catch (error) { toastError(error) } finally { button.disabled = false }
  }

  function row(item) {
    const path = `/admin/backups/${encodeURIComponent(item.name)}`
    const back = iconButton('history', t('player.backup.restore'), () => {})
    back.addEventListener('click', run(back, async () => restore(await get(path))))
    return h('div', { class: 'lib' },
      h('div', { class: 'lib__icon' }, icon('shield', { size: 22 })),
      h('div', { class: 'lib__text' },
        h('div', { class: 'lib__name' }, h('b', { text: dateText(item.createdAt) }), h('span', { class: ['pill', item.kind === 'auto' && 'pill--accent'], text: t(`player.backup.kind.${item.kind}`) })),
        h('span', { class: 'muted small', text: fmtBytes(item.size) })),
      h('div', { class: 'lib__actions' },
        h('a', { class: 'icon-btn', href: absoluteUrl(`/api/player${path}/file`), download: item.name, title: t('player.backup.download'), 'aria-label': t('player.backup.download') }, icon('download')),
        back,
        iconButton('trash', t('player.common.delete'), async () => {
          if (!await confirmDialog({ title: t('player.common.delete'), message: t('player.backup.deleteConfirm', { date: dateText(item.createdAt) }), danger: true, confirmLabel: t('player.common.delete') })) return
          try { await del(path); await load() } catch (error) { toastError(error) }
        }, { cls: 'icon-btn--danger' })))
  }

  async function load() {
    const data = await get('/admin/backups')
    clear(keep)
    for (const n of [...new Set([...KEEP, data.keep])].sort((a, b) => a - b)) {
      keep.append(h('option', { value: String(n), selected: n === data.keep, text: n ? t('player.backup.keepN', { n }) : t('player.backup.off') }))
    }
    clear(list)
    if (!data.items.length) list.append(h('p', { class: 'muted', text: t('player.backup.empty') }))
    for (const item of data.items) list.append(row(item))
  }

  const create = h('button', { type: 'button', class: 'btn btn--primary btn--sm' }, icon('plus', { size: 16 }), t('player.backup.create'))
  create.addEventListener('click', run(create, async () => {
    await post('/admin/backups')
    toast(t('player.backup.created'), { type: 'success' })
    await load()
  }))
  const file = h('input', { type: 'file', accept: '.db', hidden: true })
  const upload = h('button', { type: 'button', class: 'btn btn--outline btn--sm', onclick: () => file.click() }, icon('folder', { size: 16 }), t('player.backup.upload'))
  file.addEventListener('change', run(upload, async () => {
    const [chosen] = file.files
    file.value = ''
    if (!chosen) return
    const done = toast(t('player.backup.uploading'), { timeout: 60_000 })
    let info
    try { info = await api('/admin/backups/upload', { method: 'POST', file: chosen }) } finally { done() }
    await load()
    await restore(info)
  }))

  load().catch(toastError)
  return card(t('player.backup.title'), t('player.backup.hint'),
    settingRow(t('player.backup.keep'), t('player.backup.keepHint'), keep),
    list,
    h('div', { class: 'row-actions row-actions--start' }, create, upload, file))
}
