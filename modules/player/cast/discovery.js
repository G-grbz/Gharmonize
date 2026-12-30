// Finds speakers and TVs on the home network: DLNA renderers (SSDP) and
// Chromecast devices (mDNS). Runs only while somebody looks for a device.
// Everything a device says about itself is untrusted: only addresses of the
// home network are used, and only the one the answer came from.

import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import net from 'node:net'
import os from 'node:os'
import { classifyClientIp, normalizeIp } from '../network.js'

const SSDP = { address: '239.255.255.250', port: 1900 }
const MDNS = { address: '224.0.0.251', port: 5353 }
const RENDERER = 'urn:schemas-upnp-org:device:MediaRenderer:1'
const MAX_XML = 256 * 1024
const MAX_DEVICES = 40

export const isHomeAddress = (ip) => net.isIPv4(ip) && classifyClientIp(ip) === 'lan'

export function unescapeXml(text) {
  return String(text || '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (whole, dec, hex, name) => {
    if (name) return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()]
    const code = dec ? Number(dec) : Number.parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

/** Text of the first <name> element, whatever its namespace prefix. */
export function xmlText(xml, name) {
  const match = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([^<]*)</`, 'i').exec(String(xml || ''))
  return match ? unescapeXml(match[1].trim()) : ''
}

const label = (text, fallback) => String(text || '').replace(/\p{C}/gu, '').trim().slice(0, 80) || fallback

/** Device description → what is needed to control it, or null. */
export function parseRenderer(xml, location, allowed = isHomeAddress) {
  const at = new URL(location)
  const base = xmlText(xml, 'URLBase')
  const services = {}
  for (const [, block] of String(xml).matchAll(/<service>([\s\S]*?)<\/service>/gi)) {
    const type = xmlText(block, 'serviceType')
    const key = /:(AVTransport|RenderingControl|ConnectionManager):\d+$/.exec(type)?.[1]
    if (!key || services[key]) continue
    let url
    try { url = new URL(xmlText(block, 'controlURL'), base || location) } catch { continue }
    // Never follow a description to some other machine.
    if (url.protocol !== 'http:' || url.hostname !== at.hostname || !allowed(url.hostname)) continue
    services[key] = { type, url: url.href }
  }
  if (!services.AVTransport) return null
  const udn = xmlText(xml, 'UDN') || location
  return {
    id: `dlna-${Buffer.from(udn).toString('base64url').slice(0, 80)}`,
    kind: 'dlna',
    name: label(xmlText(xml, 'friendlyName'), at.hostname),
    model: label(xmlText(xml, 'modelName'), ''),
    address: at.hostname,
    services
  }
}

export async function readLimited(res, max = MAX_XML) {
  const chunks = []
  let size = 0
  for await (const chunk of res.body || []) {
    size += chunk.length
    if (size > max) throw new Error('answer too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function describeRenderer(location, from, { fetchImpl = fetch, allowed = isHomeAddress } = {}) {
  let url
  try { url = new URL(location) } catch { return null }
  if (url.protocol !== 'http:' || url.hostname !== from || !allowed(url.hostname)) return null
  const res = await fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.timeout(4000) })
  if (!res.ok) return null
  return parseRenderer(await readLimited(res), url.href, allowed)
}

// ---- mDNS -----------------------------------------------------------------------

const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 }

export function mdnsQuery(name) {
  const labels = name.split('.').map((part) => Buffer.concat([Buffer.from([Buffer.byteLength(part)]), Buffer.from(part)]))
  const header = Buffer.alloc(12)
  header.writeUInt16BE(1, 4)
  // PTR, class IN with the "answer me directly" bit.
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, TYPE.PTR, 0x80, 1])])
}

function readName(buf, offset) {
  const parts = []
  let at = offset
  let next = null
  // Each pointer has to lead backwards, so a packet cannot loop forever.
  let limit = buf.length
  for (;;) {
    if (at >= buf.length) throw new Error('bad name')
    const len = buf[at]
    if ((len & 0xc0) === 0xc0) {
      const target = buf.readUInt16BE(at) & 0x3fff
      next ??= at + 2
      if (target >= limit || target >= at) throw new Error('bad pointer')
      limit = target
      at = target
      continue
    }
    if (len > 63) throw new Error('bad label')
    at += 1
    if (!len) break
    if (at + len > buf.length) throw new Error('bad label')
    parts.push(buf.toString('utf8', at, at + len))
    at += len
  }
  return { name: parts.join('.'), next: next ?? at }
}

/** Chromecast devices in an mDNS answer: [{ port, txt }]. */
export function parseCastAnswer(buf) {
  let at = 12
  const srv = new Map()
  const txt = new Map()
  for (let i = buf.readUInt16BE(4); i > 0; i -= 1) at = readName(buf, at).next + 4
  const records = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10)
  for (let i = 0; i < Math.min(records, 200) && at < buf.length; i += 1) {
    const { name, next } = readName(buf, at)
    const type = buf.readUInt16BE(next)
    const length = buf.readUInt16BE(next + 8)
    const data = next + 10
    if (data + length > buf.length) throw new Error('bad record')
    if (/\._googlecast\._tcp\.local$/i.test(name)) {
      if (type === TYPE.SRV) srv.set(name, buf.readUInt16BE(data + 4))
      if (type === TYPE.TXT) {
        const values = {}
        for (let p = data; p < data + length;) {
          const len = buf[p]
          const text = buf.toString('utf8', p + 1, Math.min(p + 1 + len, data + length))
          const eq = text.indexOf('=')
          if (eq > 0) values[text.slice(0, eq).toLowerCase()] = text.slice(eq + 1)
          p += 1 + len
        }
        txt.set(name, values)
      }
    }
    at = data + length
  }
  return [...srv].map(([name, port]) => ({ port, txt: txt.get(name) || {} }))
}

export function castDevice(address, { port, txt }) {
  // Bit 2 of "ca": the device has a speaker or a screen with sound.
  if (txt.ca && !(Number(txt.ca) & 4)) return null
  const id = txt.id || `${address}:${port}`
  return { id: `cast-${Buffer.from(id).toString('base64url').slice(0, 80)}`, kind: 'cast', name: label(txt.fn, address), model: label(txt.md, ''), address, port }
}

// ---- search ----------------------------------------------------------------------

function homeInterfaces() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && !a.internal && (a.family === 'IPv4' || a.family === 4) && isHomeAddress(a.address)).map((a) => a.address)
}

function ask(local, sends, onMessage, ms) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4' })
    const timers = []
    const close = () => { timers.forEach(clearTimeout); try { socket.close() } catch {} resolve() }
    socket.on('error', close)
    socket.on('message', (msg, from) => { try { onMessage(msg, normalizeIp(from.address)) } catch {} })
    socket.bind(0, local, () => {
      try { if (local) socket.setMulticastInterface(local) } catch {}
      // Twice: a lost packet would hide a device.
      for (const delay of [0, 600]) {
        timers.push(setTimeout(() => { for (const { data, port, address } of sends) socket.send(data, port, address, () => {}) }, delay))
      }
      timers.push(setTimeout(close, ms))
    })
  })
}

const ssdpSearch = (host, target) => Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${host}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${target}\r\n\r\n`)

/** The devices that answer within `ms`; `addresses` are asked directly too. */
export async function findDevices({ addresses = [], ms = 3000, fetchImpl = fetch, interfaces = homeInterfaces } = {}) {
  const found = new Map()
  const lookups = new Map()
  const add = (device) => { if (device && found.size < MAX_DEVICES) found.set(device.id, device) }

  const onSsdp = (msg, from) => {
    const location = /^location:\s*(\S+)/im.exec(msg.toString('latin1'))?.[1]
    if (!location || !isHomeAddress(from) || lookups.has(location) || lookups.size >= MAX_DEVICES) return
    lookups.set(location, describeRenderer(location, from, { fetchImpl }).then(add, () => {}))
  }
  const onMdns = (msg, from) => {
    if (!isHomeAddress(from)) return
    for (const answer of parseCastAnswer(msg)) add(castDevice(from, answer))
  }

  const query = mdnsQuery('_googlecast._tcp.local')
  const manual = []
  for (const value of addresses.slice(0, 20)) {
    const ip = net.isIPv4(value) ? value : (await dns.lookup(value, { family: 4 }).catch(() => null))?.address
    if (ip && isHomeAddress(ip)) manual.push(ip)
  }
  const jobs = interfaces().flatMap((local) => [
    ask(local, [{ data: ssdpSearch('239.255.255.250:1900', RENDERER), ...SSDP }], onSsdp, ms),
    ask(local, [{ data: query, ...MDNS }], onMdns, ms)
  ])
  if (manual.length) {
    jobs.push(ask(undefined, manual.map((address) => ({ data: ssdpSearch(`${address}:1900`, RENDERER), port: 1900, address })), onSsdp, ms))
    jobs.push(ask(undefined, manual.map((address) => ({ data: query, port: 5353, address })), onMdns, ms))
  }
  await Promise.all(jobs)
  await Promise.all(lookups.values())
  // A Chromecast entered by hand that does not answer mDNS across networks.
  await Promise.all(manual.filter((ip) => ![...found.values()].some((d) => d.address === ip && d.kind === 'cast')).map(async (ip) => {
    try {
      const res = await fetchImpl(`http://${ip}:8008/setup/eureka_info?params=name,device_info`, { redirect: 'error', signal: AbortSignal.timeout(2500) })
      const info = JSON.parse(await readLimited(res))
      if (info?.name) add(castDevice(ip, { port: 8009, txt: { fn: String(info.name), id: String(info.ssdp_udn || ip), md: String(info.device_info?.model_name || '') } }))
    } catch {}
  }))
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}
