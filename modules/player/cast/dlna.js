// DLNA / UPnP renderer (most TVs, AV receivers, Sonos, Kodi): SOAP calls over
// plain HTTP on the home network.

import { xmlText, readLimited } from './discovery.js'

const FLAGS = 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
export const DLNA_FEATURES = FLAGS

const escapeXml = (text) => String(text ?? '').replace(/\p{Cc}/gu, ' ').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c])

export function clockTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':')
}

export function parseClockTime(text) {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?/.exec(String(text || ''))
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(`0.${match[4] || 0}`) : null
}

export function didl(media) {
  return `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="1" parentID="0" restricted="1"><dc:title>${escapeXml(media.title)}</dc:title><dc:creator>${escapeXml(media.artist)}</dc:creator><upnp:artist>${escapeXml(media.artist)}</upnp:artist><upnp:album>${escapeXml(media.album)}</upnp:album>${media.artUrl ? `<upnp:albumArtURI>${escapeXml(media.artUrl)}</upnp:albumArtURI>` : ''}<upnp:class>object.item.audioItem.musicTrack</upnp:class><res protocolInfo="http-get:*:${escapeXml(media.contentType)}:${FLAGS}" duration="${clockTime(media.duration)}">${escapeXml(media.url)}</res></item></DIDL-Lite>`
}

export function createDlnaDriver(device, { fetchImpl = fetch } = {}) {
  let formats = null
  let volumeKnown = null

  async function call(service, action, args = {}, ms = 8000) {
    const { type, url } = device.services[service] || {}
    if (!url) throw Object.assign(new Error(`${service} is not supported`), { refused: true })
    const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${escapeXml(type)}">${Object.entries({ ...(service === 'ConnectionManager' ? {} : { InstanceID: 0 }), ...args }).map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${type}#${action}"` },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(ms)
    })
    const text = await readLimited(res)
    if (!res.ok) throw Object.assign(new Error(`${action}: ${xmlText(text, 'errorDescription') || res.status}`), { upnp: Number(xmlText(text, 'errorCode')) || 0, refused: true })
    return text
  }

  // 701: "not possible right now" (already stopped, still loading).
  const relaxed = (promise) => promise.catch((error) => { if (!error.upnp) throw error })

  return {
    async supports(contentType) {
      if (!formats) {
        const sink = await call('ConnectionManager', 'GetProtocolInfo').then((xml) => xmlText(xml, 'Sink'), (error) => { if (error.refused) return ''; throw error })
        formats = new Set(sink.toLowerCase().split(',').map((entry) => entry.split(':')[2]?.split(';')[0]?.trim()).filter(Boolean))
      }
      // The names in use for one format differ from device to device.
      const names = { 'audio/flac': ['audio/flac', 'audio/x-flac'], 'audio/mp4': ['audio/mp4', 'audio/x-m4a', 'audio/m4a'], 'audio/wav': ['audio/wav', 'audio/x-wav', 'audio/wave'] }[contentType] || [contentType]
      return names.some((name) => formats.has(name))
    },

    async load(media) {
      await relaxed(call('AVTransport', 'Stop'))
      await call('AVTransport', 'SetAVTransportURI', { CurrentURI: media.url, CurrentURIMetaData: didl(media) }, 20_000)
      // Some renderers need a moment before they accept Play.
      for (let i = 0; ; i += 1) {
        try { await call('AVTransport', 'Play', { Speed: 1 }, 20_000); break } catch (error) {
          if (i >= 4 || !error.upnp) throw error
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
      }
      if (media.startAt > 1) await relaxed(this.seek(media.startAt))
    },
    play: () => call('AVTransport', 'Play', { Speed: 1 }),
    pause: () => relaxed(call('AVTransport', 'Pause')),
    stop: () => relaxed(call('AVTransport', 'Stop')),
    seek: (seconds) => call('AVTransport', 'Seek', { Unit: 'REL_TIME', Target: clockTime(seconds) }),
    async setVolume(level) {
      volumeKnown = Math.round(level * 100)
      await relaxed(call('RenderingControl', 'SetVolume', { Channel: 'Master', DesiredVolume: volumeKnown }))
    },

    async status() {
      const [transport, position] = await Promise.all([call('AVTransport', 'GetTransportInfo'), call('AVTransport', 'GetPositionInfo')])
      if (volumeKnown === null) {
        volumeKnown = await call('RenderingControl', 'GetVolume', { Channel: 'Master' }).then((xml) => Number.parseInt(xmlText(xml, 'CurrentVolume'), 10), () => NaN)
      }
      const state = xmlText(transport, 'CurrentTransportState').toUpperCase()
      return {
        state: state === 'PLAYING' ? 'playing' : state.startsWith('PAUSED') ? 'paused' : state === 'TRANSITIONING' ? 'loading' : 'idle',
        position: parseClockTime(xmlText(position, 'RelTime')),
        url: xmlText(position, 'TrackURI') || null,
        volume: Number.isFinite(volumeKnown) ? Math.min(1, volumeKnown / 100) : null
      }
    },
    close: async () => {}
  }
}
