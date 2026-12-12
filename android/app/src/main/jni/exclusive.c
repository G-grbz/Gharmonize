#include <aaudio/AAudio.h>
#include <jni.h>
#include <stdint.h>

#define JNI(name) Java_com_gharmonize_player_playback_UsbNative_##name
#define ARGS JNIEnv *env, jobject self
#define STREAM ((AAudioStream *)(intptr_t)handle)

// Called exclusively on ExoPlayer's playback thread. Never accept a shared
// stream, silent device substitution, or a different application PCM format.
JNIEXPORT jlong JNICALL JNI(open)(ARGS, jint device, jint rate, jboolean floating) {
    AAudioStreamBuilder *builder = NULL;
    AAudioStream *stream = NULL;
    aaudio_format_t format = floating ? AAUDIO_FORMAT_PCM_FLOAT : AAUDIO_FORMAT_PCM_I16;
    if (device <= 0 || rate <= 0 || AAudio_createStreamBuilder(&builder) != AAUDIO_OK) return 0;
    AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_OUTPUT);
    AAudioStreamBuilder_setDeviceId(builder, device);
    AAudioStreamBuilder_setChannelCount(builder, 2);
    AAudioStreamBuilder_setFormat(builder, format);
    AAudioStreamBuilder_setSampleRate(builder, rate);
    AAudioStreamBuilder_setSharingMode(builder, AAUDIO_SHARING_MODE_EXCLUSIVE);
    AAudioStreamBuilder_setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
    aaudio_result_t result = AAudioStreamBuilder_openStream(builder, &stream);
    AAudioStreamBuilder_delete(builder);
    if (result != AAUDIO_OK || !stream) return 0;
    if (AAudioStream_getDeviceId(stream) != device ||
        AAudioStream_getSharingMode(stream) != AAUDIO_SHARING_MODE_EXCLUSIVE ||
        AAudioStream_getSampleRate(stream) != rate ||
        AAudioStream_getFormat(stream) != format ||
        AAudioStream_getChannelCount(stream) != 2) {
        AAudioStream_close(stream);
        return 0;
    }
    return (jlong)(intptr_t)stream;
}

JNIEXPORT jint JNICALL JNI(write)(ARGS, jlong handle, jobject pcm, jint offset, jint size) {
    if (!handle || !pcm || offset < 0 || size < 0) return AAUDIO_ERROR_ILLEGAL_ARGUMENT;
    uint8_t *data = (*env)->GetDirectBufferAddress(env, pcm);
    jlong capacity = (*env)->GetDirectBufferCapacity(env, pcm);
    int frame = AAudioStream_getFormat(STREAM) == AAUDIO_FORMAT_PCM_FLOAT ? 8 : 4;
    if (!data || capacity < (jlong)offset + size || size % frame) return AAUDIO_ERROR_ILLEGAL_ARGUMENT;
    // Non-blocking. Media3 retains the unwritten tail and retries.
    int n = AAudioStream_write(STREAM, data + offset, size / frame, 0);
    return n < 0 ? n : n * frame;
}

JNIEXPORT jint JNICALL JNI(start)(ARGS, jlong handle) { return AAudioStream_requestStart(STREAM); }
JNIEXPORT jint JNICALL JNI(pause)(ARGS, jlong handle) { return AAudioStream_requestPause(STREAM); }
JNIEXPORT jint JNICALL JNI(stop)(ARGS, jlong handle) { return AAudioStream_requestStop(STREAM); }
JNIEXPORT jint JNICALL JNI(flush)(ARGS, jlong handle) { return AAudioStream_requestFlush(STREAM); }
JNIEXPORT jint JNICALL JNI(capacity)(ARGS, jlong handle) { return AAudioStream_getBufferSizeInFrames(STREAM); }
JNIEXPORT jlong JNICALL JNI(readFrames)(ARGS, jlong handle) {
    if (AAudioStream_getState(STREAM) == AAUDIO_STREAM_STATE_DISCONNECTED) return -1;
    return AAudioStream_getFramesRead(STREAM);
}
JNIEXPORT void JNICALL JNI(close)(ARGS, jlong handle) { AAudioStream_close(STREAM); }
