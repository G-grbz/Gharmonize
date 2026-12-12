package com.gharmonize.player.playback

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.media.AudioDeviceInfo
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

/** User-initiated only. Do not claim a USB interface or change any clock. */
internal object UsbProbe {
  private fun UsbDevice.hasPlayback(): Boolean = (0 until interfaceCount).any { i ->
    val iface = getInterface(i)
    iface.interfaceClass == UsbConstants.USB_CLASS_AUDIO && iface.interfaceSubclass == 2 &&
      (0 until iface.endpointCount).any { n ->
        val ep = iface.getEndpoint(n)
        ep.direction == UsbConstants.USB_DIR_OUT && ep.type == UsbConstants.USB_ENDPOINT_XFER_ISOC
      }
  }

  private suspend fun permission(context: Context, manager: UsbManager, device: UsbDevice): Boolean {
    if (manager.hasPermission(device)) return true
    val action = "${context.packageName}.USB_READ.${UUID.randomUUID()}"
    val result = CompletableDeferred<Boolean>()
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == action) result.complete(manager.hasPermission(device))
      }
    }
    val pending = PendingIntent.getBroadcast(context, 0, Intent(action).setPackage(context.packageName),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT)
    ContextCompat.registerReceiver(context, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
    try {
      manager.requestPermission(device, pending)
      return withTimeoutOrNull(60000L) { result.await() } == true
    } finally {
      context.unregisterReceiver(receiver)
      pending.cancel()
    }
  }

  suspend fun read(context: Context, output: AudioDeviceInfo): UsbPlaybackCaps? = withContext(Dispatchers.IO) {
    val manager = context.getSystemService(UsbManager::class.java) ?: return@withContext null
    val name = output.productName.toString()
    val candidates = manager.deviceList.values.filter { it.hasPlayback() }
    val device = candidates.singleOrNull { usb ->
      val product = usb.productName?.trim().orEmpty()
      product.isNotEmpty() && name.endsWith(product, ignoreCase = true)
    } ?: candidates.singleOrNull() ?: return@withContext null
    if (!permission(context, manager, device)) return@withContext null
    val connection = manager.openDevice(device) ?: return@withContext null
    try {
      UsbDescriptors.parse(connection.rawDescriptors) { clock ->
        // USB Audio Class 2 clock frequency GET_RANGE, device-to-host only.
        val data = ByteArray(2 + 128 * 12)
        fun read(length: Int) = connection.controlTransfer(0xa1, 2, 0x100, clock, data, length, 350)
        if (read(2) != 2) return@parse emptyList()
        val count = (data[0].toInt() and 255) or ((data[1].toInt() and 255) shl 8)
        if (count !in 1..128) return@parse emptyList()
        val length = 2 + count * 12
        if (read(length) == length) UsbDescriptors.ranges(data.copyOf(length)) else emptyList()
      }.takeIf { it.bits.isNotEmpty() || it.floatBits.isNotEmpty() }
    } finally {
      connection.close()
    }
  }
}
