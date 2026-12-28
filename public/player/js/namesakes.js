// "Two artists, one name" (administrators): stores put artists who share a
// name on one page. Here their releases are given to the right one, label by
// label; single releases can differ from their label. New songs and releases
// follow the same choice.

import { app } from './app.js'
import { get, put, del, artworkUrl } from './api.js'
import { h, t, icon, artwork, modal, confirmDialog, spinner, toast, toastError } from './dom.js'

const MAX_ARTISTS = 6
const refresh = () => window.dispatchEvent(new HashChangeEvent('hashchange'))

/** `release`: Deezer id of the release that turned out to be somebody else's. */
export function openNamesakes(artistId, { release = null, name = '' } = {}) {
  let closed = false
  return modal({
    title: t('player.namesakes.title', { name }),
    wide: true,
    onClose: () => { closed = true },
    build: (close) => {
      const root = h('div', { class: 'gap-wizard names' }, h('div', { class: 'view-loading' }, spinner(32)))
      const load = () => get(`/artists/${artistId}/namesakes`, { release, lang: document.documentElement.lang || 'en' })
      load().then((data) => { if (!closed) paint(root, artistId, data, { close, load, isClosed: () => closed }) })
        .catch((error) => { toastError(error); close() })
      return root
    }
  })
}

function paint(root, artistId, data, { close, load, isClosed }) {
  const artists = data.artists.map((a) => ({ ...a, ref: `a${a.id}` }))
  let added = 0
  const addArtist = (photo = false) => { artists.push({ ref: `n${++added}`, id: null, note: '', photo }) }
  if (artists.length < 2) addArtist()
  const refOf = (id) => artists.find((a) => a.id === id)?.ref || artists[0].ref
  // Release key → artist ref, and the labels in the order they came.
  const chosen = new Map()
  const sure = new Set()
  let groups = []
  const take = (answer) => {
    groups = answer.groups
    for (const group of groups) {
      // A release seen later goes with the rest of its label.
      const label = group.key && group.releases.map((r) => chosen.get(r.key)).find(Boolean)
      for (const r of group.releases) {
        if (r.sure) sure.add(r.key)
        if (!chosen.has(r.key)) chosen.set(r.key, label || refOf(r.artistId))
      }
    }
  }
  take(data)
  // Opened from a release that is not by the artist: its label goes over.
  const applyFocus = (answer) => {
    const group = answer.focus && groups.find((g) => g.key === answer.focus.label)
    if (!group) return false
    for (const r of group.releases) if ((group.key || r.key === answer.focus.release) && !sure.has(r.key)) chosen.set(r.key, artists[1].ref)
    return true
  }
  let focused = applyFocus(data)
  // The automatic division: applied by itself the first time, on request to
  // artists who are already separated. `check`: could be either's.
  let suggestion = null
  let touched = false // the user already chose something
  const check = new Set()
  const bigLabel = (ref) => groups.filter((g) => g.key && g.releases.some((r) => chosen.get(r.key) === ref))
    .sort((a, b) => b.releases.length - a.releases.length)[0]?.label || ''
  const autoDivide = () => {
    if (!suggestion || artists.length !== 2) return false
    // Opened from somebody else's release: that side is the second artist.
    const flip = data.focus && !data.split && suggestion.releases[data.focus.release] === 0
    check.clear()
    for (const key of suggestion.check) check.add(key)
    for (const [key, side] of Object.entries(suggestion.releases)) chosen.set(key, artists[flip ? 1 - side : side].ref)
    // A name for each, until the user writes a better one.
    for (const a of artists) if (!a.note.trim()) a.note = bigLabel(a.ref)
    return true
  }
  const receive = (answer) => {
    suggestion = answer.suggestion
    data.focus ||= answer.focus
    if (!data.split && !touched && !answer.pending) autoDivide()
  }
  receive(data)

  const labelOf = (a) => a.note.trim() || t('player.namesakes.nth', { n: artists.indexOf(a) + 1 })
  const people = h('div', { class: 'names__people' })
  const hint = h('p', { class: 'names__hint' })
  const list = h('div', { class: 'names__list' })
  const status = h('span', { class: 'gap-footer__status' })
  const save = h('button', { type: 'button', class: 'btn btn--primary', text: t('player.common.save') })
  const open = new Set()
  let order = null
  const auto = h('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: t('player.namesakes.auto'), onclick: () => { if (autoDivide()) { order = null; paintPeople(); paintList() } } })
  const swap = h('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: t('player.namesakes.swap'), onclick: () => {
    const [a, b] = artists
    for (const [key, ref] of chosen) chosen.set(key, ref === a.ref ? b.ref : a.ref)
    ;[a.note, b.note] = [b.note, a.note]
    ;[a.photo, b.photo] = [b.photo, a.photo]
    paintPeople(); paintList()
  } })
  let pending = data.pending || 0

  // One button per artist; `current`: the active ref, null when mixed.
  const picker = (current, onPick, label) => h('div', { class: 'segmented names__pick', role: 'group', 'aria-label': label },
    artists.map((a, i) => h('button', {
      type: 'button', class: ['segmented__btn', `names__c${i}`, current === a.ref && 'is-active'], 'aria-pressed': String(current === a.ref), text: labelOf(a),
      onclick: (e) => { e.stopPropagation(); touched = true; onPick(a.ref); paintList() }
    })))

  function paintPeople() {
    people.replaceChildren(...artists.map((a, i) => {
      const note = h('input', { class: 'input', type: 'text', value: a.note, maxlength: 60, placeholder: t('player.namesakes.notePlaceholder'), 'aria-label': t('player.namesakes.note') })
      note.addEventListener('input', () => { a.note = note.value; paintList() })
      const photo = h('input', { type: 'checkbox', class: 'gap-check', checked: a.photo })
      photo.addEventListener('change', () => { a.photo = photo.checked })
      return h('div', { class: ['names__person', `names__c${i}`] },
        h('span', { class: 'names__dot', 'aria-hidden': 'true', text: String(i + 1) }),
        h('div', { class: 'names__fields' },
          note,
          h('label', { class: 'names__photo' }, photo, h('span', { text: t('player.namesakes.photo') })),
          i === 0 ? h('small', { class: 'muted', text: t('player.namesakes.firstHint') }) : null),
        !a.id && artists.length > 2
          ? h('button', { type: 'button', class: 'icon-btn', title: t('player.namesakes.remove'), 'aria-label': t('player.namesakes.remove'), onclick: () => {
              artists.splice(i, 1)
              for (const [key, ref] of chosen) if (ref === a.ref) chosen.set(key, artists[0].ref)
              paintPeople(); paintList()
            } }, icon('close', { size: 18 }))
          : null)
    }), ...(artists.length < MAX_ARTISTS ? [h('button', { type: 'button', class: 'link-btn names__add', text: t('player.namesakes.add'), onclick: () => { addArtist(); paintPeople(); paintList() } })] : []))
  }

  const releaseArt = (r) => artwork(r.artwork ? artworkUrl(r.artwork, 96) : r.artworkUrl, { alt: '', cls: 'gap-release__art', placeholder: 'album', seed: r.title })

  function groupRow(group) {
    const refs = new Set(group.releases.map((r) => chosen.get(r.key)))
    const title = group.label || t('player.namesakes.noLabel')
    const isOpen = open.has(group.key)
    const isDoubtful = group.releases.some((r) => check.has(r.key))
    const isNew = !isDoubtful && data.split && group.releases.every((r) => !r.sure)
    const setAll = (ref) => { for (const r of group.releases) { chosen.set(r.key, ref); check.delete(r.key) } }
    const songs = isOpen
      ? h('div', { class: 'gap-release__songs' }, group.releases.map((r) => h('div', { class: 'names__release' },
          releaseArt(r),
          h('span', { class: 'gap-release__info' }, h('b', { text: r.title }), h('small', { text: [r.year, r.library ? t('player.downloads.inLibrary') : null].filter(Boolean).join(' · ') })),
          picker(chosen.get(r.key), (ref) => { chosen.set(r.key, ref); check.delete(r.key) }, r.title))))
      : null
    const flip = () => { isOpen ? open.delete(group.key) : open.add(group.key); paintList() }
    return h('div', { class: ['gap-release', isOpen && 'is-open'] },
      h('div', { class: 'gap-release__head names__head', onclick: flip },
        releaseArt(group.releases.find((r) => r.artwork || r.artworkUrl) || group.releases[0]),
        h('span', { class: 'gap-release__info' },
          h('b', {}, title, isDoubtful ? h('span', { class: 'chip-mini chip-mini--warn', text: t('player.namesakes.check') }) : null, isNew ? h('span', { class: 'chip-mini chip-mini--warn', text: t('player.namesakes.new') }) : null),
          h('small', { text: `${t('player.namesakes.releases', { n: group.releases.length })} · ${group.releases.slice(0, 4).map((r) => r.title).join(', ')}` })),
        picker(refs.size === 1 ? [...refs][0] : null, setAll, title),
        h('button', { type: 'button', class: 'gap-release__toggle', 'aria-expanded': String(isOpen), 'aria-label': t(isOpen ? 'player.gaps.hideSongs' : 'player.gaps.showSongs'), onclick: (e) => { e.stopPropagation(); flip() } }, icon('chevD', { size: 18 }))),
      songs)
  }

  function paintList() {
    // The ones to look at come first.
    const doubt = (g) => (g.releases.some((r) => check.has(r.key)) ? 0 : 1)
    if (!order) order = [...groups].sort((a, b) => doubt(a) - doubt(b))
    list.replaceChildren(...order.map(groupRow))
    hint.hidden = !suggestion || (data.split && !check.size)
    hint.textContent = check.size ? t('player.namesakes.autoCheck', { n: order.filter((g) => !doubt(g)).length }) : t('player.namesakes.autoDone')
    auto.hidden = swap.hidden = artists.length !== 2
    auto.disabled = !suggestion
    const counts = artists.map((a) => `${labelOf(a)}: ${[...chosen.values()].filter((ref) => ref === a.ref).length}`)
    status.textContent = pending ? t('player.namesakes.reading', { n: pending }) : counts.join(' · ')
    save.disabled = pending > 0 || new Set(chosen.values()).size < 2
  }

  save.addEventListener('click', async () => {
    const labels = {}
    for (const group of groups) {
      if (!group.key) continue
      // The label goes to the artist most of its releases were given to.
      const votes = new Map()
      for (const r of group.releases) votes.set(chosen.get(r.key), (votes.get(chosen.get(r.key)) || 0) + 1)
      labels[group.key] = [...votes].sort((a, b) => b[1] - a[1])[0][0]
    }
    const used = new Set(chosen.values())
    save.disabled = true
    try {
      await put(`/artists/${artistId}/namesakes`, {
        artists: artists.filter((a, i) => i === 0 || a.id || used.has(a.ref)).map(({ ref, id, note, photo }) => ({ ref, id, note, photo })),
        labels,
        releases: Object.fromEntries(chosen)
      })
      toast(t('player.namesakes.saved'), { type: 'success' })
      close(true)
      refresh()
    } catch (error) { toastError(error); save.disabled = false }
  })

  const merge = data.split
    ? h('button', { type: 'button', class: 'btn btn--ghost', text: t('player.namesakes.merge'), onclick: async () => {
        if (!(await confirmDialog({ title: t('player.namesakes.merge'), message: t('player.namesakes.mergeText', { name: data.name }) }))) return
        try {
          const res = await del(`/artists/${artistId}/namesakes`)
          toast(t('player.namesakes.merged'), { type: 'success' })
          close(true)
          if (window.location.hash === `#/artist/${artistId}` && res.artistId !== artistId) app.nav(`/artist/${res.artistId}`)
          else refresh()
        } catch (error) { toastError(error) }
      } })
    : null

  root.replaceChildren(
    h('p', { class: 'muted gap-wizard__lead', text: t('player.namesakes.lead') }),
    people,
    h('div', { class: 'names__tools' }, auto, swap),
    hint, list,
    h('div', { class: 'gap-footer' }, status, merge, save))
  paintPeople()
  paintList()

  // Labels are still being looked up: ask again until all are there (or
  // nothing more arrives, e.g. the store does not answer).
  const more = async (stuck = 0) => {
    if (!pending || isClosed()) return
    try {
      const next = await load()
      if (isClosed()) return
      const before = pending
      pending = next.pending
      if (pending >= before && stuck >= 2) pending = 0
      take(next)
      focused ||= applyFocus(next)
      receive(next)
      order = null
      if (!pending) paintPeople()
      paintList()
      more(pending >= before ? stuck + 1 : 0)
    } catch { pending = 0; paintList() }
  }
  more()
}
