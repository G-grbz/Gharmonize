// Suggests which record labels belong together when two artists share a name.
// No single sign is enough, together they are: an artist re-releases their
// own songs on other labels, sings in the same language(s), appears with the
// same people, and some stores have (partly) separate profiles for them.
//
// Every label is a bag of such signs. Two groups are grown from two labels,
// the clearest label first; every possible second label is tried and the
// division that explains the signs best wins.

import { normalizeKey } from './scanner.js'

const WEIGHT = { song: 3, profile: 6, person: 2, label: 1.5, genre: 0.5, text: 0.35 }
const MAX_SEEDS = 24
// Below this a label could be either artist's: shown as "please check".
const CLEAR_MARGIN = 2

const songName = (title) => normalizeKey(String(title || '').replace(/\s*[([].*?[)\]]/g, ' ')).trim()

// Letters are kept as written here: ê, î, û or ß say more than e, i, u, ss.
function letterRuns(text) {
  const out = []
  for (const word of String(text || '').toLocaleLowerCase('tr').match(/[\p{L}]+/gu) || []) {
    const padded = ` ${word} `
    for (let i = 0; i + 3 <= padded.length; i += 1) out.push(padded.slice(i, i + 3))
  }
  return out
}

function signsOf(unit, self = '') {
  const bag = new Map()
  const add = (kind, value) => { if (value) bag.set(`${kind}:${value}`, (bag.get(`${kind}:${value}`) || 0) + 1) }
  const own = new Set(self.split(' '))
  for (const word of new Set(String(unit.label || '').split(' '))) if (word.length > 3 && !own.has(word)) add('label', word)
  const names = new Set()
  for (const release of unit.releases) {
    for (const title of [release.title, ...(release.songs || [])]) names.add(String(title || '').replace(/\s*[([].*?[)\]]/g, ' ').trim())
    for (const id of release.profiles || []) add('profile', id)
    for (const person of release.people || []) if (normalizeKey(person) !== self) add('person', normalizeKey(person))
    for (const genre of release.genres || []) add('genre', normalizeKey(genre))
  }
  for (const name of new Set([...names].map(songName))) add('song', name)
  for (const name of names) for (const run of letterRuns(name)) add('text', run)
  return bag
}

const KINDS = Object.keys(WEIGHT)
const kindOf = (sign) => sign.slice(0, sign.indexOf(':'))

class Group {
  constructor() { this.counts = new Map(); this.totals = Object.fromEntries(KINDS.map((k) => [k, 0])) }
  add(bag, sign = 1) {
    for (const [key, n] of bag) {
      const v = kindOf(key) === 'text' ? n : Math.min(n, 3)
      this.counts.set(key, (this.counts.get(key) || 0) + v * sign)
      this.totals[kindOf(key)] += v * sign
    }
  }
}

// How much better `bag` fits group a than group b (log odds).
function preference(bag, a, b, sizes) {
  let score = 0
  let text = 0
  let runs = 0
  for (const [key, n] of bag) {
    const kind = kindOf(key)
    const inA = a.counts.get(key) || 0
    const inB = b.counts.get(key) || 0
    if (!inA && !inB && kind !== 'text') continue
    const vocabulary = sizes[kind]
    const odds = Math.log((inA + 0.2) / (a.totals[kind] + 0.2 * vocabulary)) - Math.log((inB + 0.2) / (b.totals[kind] + 0.2 * vocabulary))
    if (kind === 'text') { text += odds * n; runs += n } else score += WEIGHT[kind] * Math.max(-2, Math.min(2, odds)) * Math.min(n, 3) / 2
  }
  // Long lists of titles would drown everything else: damped.
  return score + (runs ? WEIGHT.text * (text / runs) * Math.min(40, runs) : 0)
}

/**
 * `units`: [{ key, label, releases: [{ title, songs, profiles, people, genres }] }].
 * → null, or { groups: Map(key → 0 | 1), margins: Map(key → number), clear: Set(key) }.
 * Group 0 has the most releases. `self`: name key of the artists.
 */
export function guessNamesakes(units, { self = '' } = {}) {
  const list = units.filter((u) => u.releases.length).map((u) => ({ key: u.key, size: u.releases.length, bag: signsOf(u, self) }))
  if (list.length < 2) return null
  const sizes = Object.fromEntries(KINDS.map((k) => [k, 1]))
  for (const sign of new Set(list.flatMap((u) => [...u.bag.keys()]))) sizes[kindOf(sign)] += 1
  list.sort((a, b) => b.size - a.size)

  const divide = (seedA, seedB) => {
    const groups = [new Group(), new Group()]
    const side = new Map([[seedA, 0], [seedB, 1]])
    groups[0].add(seedA.bag)
    groups[1].add(seedB.bag)
    const left = new Set(list.filter((u) => u !== seedA && u !== seedB))
    while (left.size) {
      let best = null
      for (const unit of left) {
        const score = preference(unit.bag, groups[0], groups[1], sizes)
        if (!best || Math.abs(score) > Math.abs(best.score)) best = { unit, score }
      }
      const at = best.score >= 0 ? 0 : 1
      side.set(best.unit, at)
      groups[at].add(best.unit.bag)
      left.delete(best.unit)
    }
    // Early choices are looked at again with everything known.
    for (let round = 0; round < 4; round += 1) {
      let moved = false
      for (const unit of list) {
        const at = side.get(unit)
        if ([...side.values()].filter((v) => v === at).length === 1) continue
        groups[at].add(unit.bag, -1)
        const to = preference(unit.bag, groups[0], groups[1], sizes) >= 0 ? 0 : 1
        groups[to].add(unit.bag)
        if (to !== at) { side.set(unit, to); moved = true }
      }
      if (!moved) break
    }
    const margins = new Map()
    const hinted = new Set()
    let total = 0
    for (const unit of list) {
      const at = side.get(unit)
      groups[at].add(unit.bag, -1)
      // More than the sound of its titles speaks for this side.
      if ([...unit.bag.keys()].some((key) => !['text', 'genre'].includes(kindOf(key)) && groups[at].counts.get(key) > 0 && !groups[1 - at].counts.get(key))) hinted.add(unit)
      const score = preference(unit.bag, groups[0], groups[1], sizes) * (at ? -1 : 1)
      groups[at].add(unit.bag)
      margins.set(unit, score)
      total += Math.min(score, 12) * Math.sqrt(unit.size)
    }
    return { side, margins, hinted, total }
  }

  let best = null
  for (const seed of list.slice(1, MAX_SEEDS)) {
    const result = divide(list[0], seed)
    if (!best || result.total > best.total) best = result
  }
  const count = [0, 0]
  for (const [unit, at] of best.side) count[at] += unit.size
  const flip = count[1] > count[0]
  return {
    groups: new Map([...best.side].map(([u, at]) => [u.key, flip ? 1 - at : at])),
    margins: new Map([...best.margins].map(([u, m]) => [u.key, m])),
    clear: new Set([...best.margins].filter(([u, m]) => m >= CLEAR_MARGIN && (u.size > 1 || best.hinted.has(u))).map(([u]) => u.key))
  }
}

/**
 * Which of known artists a release of an unknown label belongs to.
 * `artists`: [{ id, releases }] → id, or null when it is not clear.
 */
export function placeNamesake(artists, release, { self = '' } = {}) {
  const known = artists.filter((a) => a.releases.length)
  if (known.length < 2 || known.length < artists.length) return null
  const bag = signsOf({ label: release.label, releases: [release] }, self)
  const groups = known.map((a) => {
    const group = new Group()
    for (const r of a.releases) group.add(signsOf({ label: r.label, releases: [r] }, self))
    return { id: a.id, group }
  })
  const sizes = Object.fromEntries(KINDS.map((k) => [k, 1]))
  for (const sign of new Set([...bag.keys(), ...groups.flatMap((g) => [...g.group.counts.keys()])])) sizes[kindOf(sign)] += 1
  for (const one of groups) {
    if (groups.every((other) => other === one || preference(bag, one.group, other.group, sizes) >= CLEAR_MARGIN)) return one.id
  }
  return null
}
