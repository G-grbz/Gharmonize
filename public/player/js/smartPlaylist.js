// Smart playlist editor: rules, order and size, with a live count of the
// songs they give right now.

import { get, post, patch } from './api.js'
import { h, t, icon, iconButton, clear, modal, toast, toastError, debounce, plural, fmtLong, errorText } from './dom.js'
import { refreshPlaylists } from './components.js'

// Field → comparisons (the same names as on the server) and the control used.
const FIELDS = {
  artist: 'text', title: 'text', album: 'text', genre: 'text',
  liked: 'flag', plays: 'number', played: 'days', added: 'days',
  year: 'number', minutes: 'number', lossless: 'flag'
}
const OPS = { text: ['contains', 'notContains'], number: ['atLeast', 'atMost'], days: ['within', 'notWithin'], flag: ['is', 'isNot'] }
const START = { text: '', year: '2000', plays: '5', minutes: '4', played: '90', added: '30' }
const SORTS = ['random', 'recent', 'oldest', 'mostPlayed', 'leastPlayed', 'longestAgo', 'newestYear', 'artist']
const DEFAULT_RULES = { match: 'all', rules: [{ field: 'liked', op: 'is' }, { field: 'played', op: 'notWithin', value: 90 }], sort: 'random', limit: 100 }

const option = (value, text, selected) => h('option', { value, selected: value === selected, text })

function ruleRow(rule, { genres, onChange, onRemove }) {
  const slot = h('span', { class: 'smart-rule__value' })
  const op = h('select', { class: 'select', 'aria-label': t('player.smart.comparison') })
  const field = h('select', { class: 'select', 'aria-label': t('player.smart.field') },
    Object.keys(FIELDS).map((key) => option(key, t(`player.smart.field.${key}`), rule.field)))
  let input = null

  function paint(selectedOp, value) {
    const type = FIELDS[field.value]
    clear(op)
    for (const key of OPS[type]) op.append(option(key, t(`player.smart.op.${key}`), selectedOp))
    clear(slot)
    input = null
    if (type === 'flag') return
    input = type === 'text'
      ? h('input', { class: 'input', type: 'text', maxlength: 100, value: value ?? START.text, 'aria-label': t('player.smart.value'), ...(field.value === 'genre' ? { list: genres } : {}) })
      : h('input', { class: 'input input--num', type: 'number', min: type === 'days' ? '1' : '0', step: '1', value: String(value ?? START[field.value]), 'aria-label': t('player.smart.value') })
    input.addEventListener('input', onChange)
    slot.append(input)
    if (type === 'days') slot.append(h('span', { class: 'muted', text: t('player.smart.days') }))
  }

  field.addEventListener('change', () => { paint(null, undefined); onChange() })
  op.addEventListener('change', onChange)
  paint(rule.op, rule.value)
  const row = h('div', { class: 'smart-rule' }, field, op, slot,
    iconButton('trash', t('player.smart.removeRule'), () => { row.remove(); onRemove() }, { cls: 'icon-btn--danger', size: 18 }))
  row.read = () => ({ field: field.value, op: op.value, ...(input ? { value: input.type === 'number' ? (input.value === '' ? '' : Number(input.value)) : input.value.trim() } : {}) })
  return row
}

/** Creates a smart playlist, or edits `pl`; resolves with it (or null). */
export function smartPlaylistDialog(pl = null) {
  const start = pl?.rules || DEFAULT_RULES
  return modal({
    title: t(pl ? 'player.smart.edit' : 'player.smart.create'),
    wide: true,
    build: (close) => {
      const name = h('input', { class: 'input', type: 'text', value: pl?.name || '', maxlength: 120, required: true, placeholder: t('player.smart.namePlaceholder') })
      const match = h('select', { class: 'select', 'aria-label': t('player.smart.match') }, option('all', t('player.smart.match.all'), start.match), option('any', t('player.smart.match.any'), start.match))
      const sort = h('select', { class: 'select' }, SORTS.map((key) => option(key, t(`player.smart.sort.${key}`), start.sort)))
      const limit = h('input', { class: 'input input--num', type: 'number', min: '1', max: '1000', value: String(start.limit) })
      const pub = h('input', { type: 'checkbox', checked: Boolean(pl?.isPublic) })
      const genreList = h('datalist', { id: 'smart-genres' })
      const list = h('div', { class: 'smart-rules' })
      const result = h('p', { class: 'smart-result', role: 'status' })
      const save = h('button', { type: 'submit', class: 'btn btn--primary', text: t(pl ? 'player.common.save' : 'player.common.create') })
      const read = () => ({ match: match.value, rules: [...list.children].map((row) => row.read()), sort: sort.value, limit: Number(limit.value) || 100 })

      // Answers may arrive out of order while typing: only the last one counts.
      let round = 0
      const preview = debounce(async () => {
        const mine = ++round
        const rules = read()
        if (rules.rules.some((r) => r.value === '')) { result.textContent = t('player.smart.incomplete'); return }
        try {
          const found = await post('/playlists/smart/preview', rules)
          if (mine !== round) return
          result.textContent = found.count
            ? [plural(found.count, 'player.count.track', 'player.count.tracks'), fmtLong(found.duration), found.tracks.slice(0, 3).map((x) => x.title).join(', ')].join(' · ')
            : t('player.smart.none')
        } catch (error) { if (mine === round) result.textContent = errorText(error) }
      }, 250)

      const addRow = (rule) => list.append(ruleRow(rule, { genres: 'smart-genres', onChange: preview, onRemove: preview }))
      start.rules.forEach(addRow)
      const add = h('button', { type: 'button', class: 'btn btn--outline btn--sm', onclick: () => { addRow({ field: 'artist', op: 'contains' }); preview() } }, icon('plus', { size: 16 }), t('player.smart.addRule'))
      for (const el of [match, sort]) el.addEventListener('change', preview)
      limit.addEventListener('input', preview)
      get('/genres', { limit: 200 }).then((res) => { for (const g of res.items || []) genreList.append(h('option', { value: g.name })) }).catch(() => {})
      preview()

      const form = h('form', { class: 'stack' },
        h('label', { class: 'field' }, h('span', { class: 'field__label', text: t('player.playlist.name') }), name),
        h('div', { class: 'field' }, match, list, h('div', {}, add), genreList),
        h('div', { class: 'smart-foot' },
          h('label', { class: 'field' }, h('span', { class: 'field__label', text: t('player.smart.order') }), sort),
          h('label', { class: 'field' }, h('span', { class: 'field__label', text: t('player.smart.limit') }), limit)),
        h('label', { class: 'check' }, pub, h('span', {}, h('b', { text: t('player.playlist.public') }), h('small', { class: 'muted', text: t('player.smart.publicHint') }))),
        result,
        h('div', { class: 'modal__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', text: t('player.common.cancel'), onclick: () => close(null) }), save))
      form.addEventListener('submit', async (e) => {
        e.preventDefault()
        save.disabled = true
        try {
          const body = { name: name.value.trim(), isPublic: pub.checked, rules: read() }
          const saved = pl ? await patch(`/playlists/${pl.id}`, body) : await post('/playlists', body)
          await refreshPlaylists()
          if (!pl) toast(t('player.playlist.created', { name: saved.name }), { type: 'success' })
          close(saved)
        } catch (error) { toastError(error); save.disabled = false }
      })
      return form
    }
  }).then((saved) => saved || null)
}
