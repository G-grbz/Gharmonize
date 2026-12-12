package com.gharmonize.player.playback

// Only the playback alternate settings (isochronous OUT) belong here.
// USB descriptor data is independent of the Android audio policy formats.
internal data class UsbPlaybackCaps(val bits: List<Int>, val floatBits: List<Int>, val rates: List<Int>)

internal object UsbDescriptors {
  private fun ByteArray.u(i: Int) = this[i].toInt() and 255
  private fun ByteArray.le(i: Int, size: Int): Int {
    var value = 0
    for (n in 0 until size) value = value or (u(i + n) shl (n * 8))
    return value
  }

  fun parse(raw: ByteArray, clockRates: (Int) -> List<Int>): UsbPlaybackCaps {
    val bits = sortedSetOf<Int>()
    val floats = sortedSetOf<Int>()
    val rates = sortedSetOf<Int>()
    val clocks = mutableMapOf<Int, Int>()
    val sources = mutableSetOf<Int>()
    val used = mutableSetOf<Int>()
    var control = -1
    var subclass = 0
    var protocol = 0
    var terminal = 0
    var pcm = false
    var floating = false
    var depth = 0
    val discrete = mutableListOf<Int>()
    var pos = 0
    while (pos + 2 <= raw.size) {
      val size = raw.u(pos)
      if (size < 2 || size > raw.size - pos) break
      val d = raw.copyOfRange(pos, pos + size)
      pos += size
      when (d.u(1)) {
        4 -> {
          subclass = if (size >= 9 && d.u(5) == 1) d.u(6) else 0
          protocol = if (subclass > 0) d.u(7) else 0
          if (subclass == 1) control = d.u(2)
          terminal = 0
          depth = 0
          pcm = false
          floating = false
          discrete.clear()
        }
        0x24 -> if (size >= 4) {
          val subtype = d.u(2)
          if (subclass == 1 && protocol == 0x20 && control >= 0) {
            if (subtype == 2 && size >= 8) clocks[d.u(3)] = (d.u(7) shl 8) or control
            if (subtype == 10 && size >= 8) sources += (d.u(3) shl 8) or control
          } else if (subclass == 2) {
            if (subtype == 1 && protocol == 0x20 && size >= 16 && d.u(5) == 1) {
              terminal = d.u(3)
              pcm = d.u(6) and 1 != 0
              floating = d.u(6) and 4 != 0
            } else if (subtype == 1 && protocol == 0 && size >= 7) {
              pcm = d.le(5, 2) == 1
              floating = d.le(5, 2) == 3
            } else if (subtype == 2 && d.u(3) == 1) {
              if (protocol == 0x20 && size >= 6) depth = d.u(5)
              if (protocol == 0 && size >= 8) {
                depth = d.u(6)
                val count = d.u(7)
                if (size >= 8 + count * 3) repeat(count) { discrete += d.le(8 + it * 3, 3) }
              }
            }
          }
        }
        5 -> if (subclass == 2 && size >= 7 && d.u(2) in 1..15 && d.u(3) and 3 == 1 &&
            d.u(3) and 0x30 != 0x10 && depth in 1..64 && (pcm || floating)) {
          if (pcm) bits += depth
          if (floating) floats += depth
          rates.addAll(discrete.filter { it in 1000..3072000 })
          clocks[terminal]?.let { if (it in sources) used += it }
        }
      }
    }
    used.take(4).forEach { rates += clockRates(it) }
    return UsbPlaybackCaps(bits.toList(), floats.toList(), rates.toList())
  }

  // UAC2 RANGE response, little-endian count followed by MIN, MAX, RES.
  fun ranges(data: ByteArray): List<Int> {
    if (data.size < 2) return emptyList()
    val count = data.le(0, 2)
    if (count !in 1..128 || data.size < count * 12 + 2) return emptyList()
    val result = sortedSetOf<Int>()
    repeat(count) { i ->
      val offset = 2 + 12 * i
      val min = data.le(offset, 4)
      val max = data.le(offset + 4, 4)
      val step = data.le(offset + 8, 4)
      if (min in 1000..3072000 && max in min..3072000) {
        if (min == max) result.add(min)
        else if (step > 0 && (max - min) / step <= 64) result.addAll(min..max step step)
      }
    }
    return result.toList()
  }
}
