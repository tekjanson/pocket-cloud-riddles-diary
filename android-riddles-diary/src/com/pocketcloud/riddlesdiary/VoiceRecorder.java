package com.pocketcloud.riddlesdiary;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Pure-Android 16 kHz mono PCM16 WAV voice recorder for Riddle's Diary.
 * Streams audio into memory up to 45s without launching system dialogs or taking focus.
 */
public class VoiceRecorder {
    public interface Listener {
        void onProgress(long elapsedMs, int peakAmp);
        void onAutoStopped(byte[] wavBytes);
        void onError(String message);
    }

    public static final int SAMPLE_RATE = 16000;
    private static final int MAX_DURATION_MS = 45000;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean recording = false;
    private volatile boolean cancelled = false;
    private AudioRecord audioRecord;
    private Thread captureThread;
    private ByteArrayOutputStream pcmBuffer;

    public boolean isRecording() {
        return recording;
    }

    public synchronized void start(Listener listener) {
        if (recording) return;
        cancelled = false;
        int minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
        );
        if (minBuf <= 0) minBuf = SAMPLE_RATE;
        int bufSize = Math.max(minBuf * 2, SAMPLE_RATE / 2);

        AudioRecord rec = createAudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, bufSize);
        if (rec == null || rec.getState() != AudioRecord.STATE_INITIALIZED) {
            if (rec != null) rec.release();
            rec = createAudioRecord(MediaRecorder.AudioSource.MIC, bufSize);
        }
        if (rec == null || rec.getState() != AudioRecord.STATE_INITIALIZED) {
            if (rec != null) rec.release();
            if (listener != null) {
                mainHandler.post(() -> listener.onError("Microphone unavailable"));
            }
            return;
        }

        audioRecord = rec;
        pcmBuffer = new ByteArrayOutputStream(SAMPLE_RATE * 4);
        recording = true;

        final AudioRecord activeRec = rec;
        final int readChunkBytes = Math.max(1024, Math.min(bufSize, 3200));

        captureThread = new Thread(() -> {
            byte[] buf = new byte[readChunkBytes];
            long startMs = System.currentTimeMillis();
            long lastNotifyMs = 0L;
            boolean hitMax = false;
            try {
                activeRec.startRecording();
                while (recording && !cancelled) {
                    int n = activeRec.read(buf, 0, buf.length);
                    if (n > 0) {
                        pcmBuffer.write(buf, 0, n);
                        long now = System.currentTimeMillis();
                        if (now - lastNotifyMs >= 150L) {
                            lastNotifyMs = now;
                            int peak = computePeak(buf, n);
                            long elapsed = now - startMs;
                            if (listener != null) {
                                mainHandler.post(() -> listener.onProgress(elapsed, peak));
                            }
                        }
                        if (System.currentTimeMillis() - startMs >= MAX_DURATION_MS) {
                            hitMax = true;
                            recording = false;
                            break;
                        }
                    } else if (n < 0) {
                        break;
                    }
                }
            } catch (Throwable t) {
                if (!cancelled && listener != null) {
                    String msg = t.getMessage() != null ? t.getMessage() : "Audio capture failed";
                    mainHandler.post(() -> listener.onError(msg));
                }
            } finally {
                try {
                    activeRec.stop();
                } catch (Throwable ignored) {
                }
                try {
                    activeRec.release();
                } catch (Throwable ignored) {
                }
            }
            if (hitMax && !cancelled && listener != null) {
                byte[] wav = buildWavFromBuffer();
                mainHandler.post(() -> listener.onAutoStopped(wav));
            }
        }, "RiddlesDiaryVoiceRec");
        captureThread.start();
    }

    public synchronized byte[] stopAndBuildWav() {
        if (!recording && captureThread == null) {
            return new byte[0];
        }
        recording = false;
        Thread t = captureThread;
        captureThread = null;
        if (t != null) {
            try {
                t.join(1500);
            } catch (InterruptedException ignored) {
            }
        }
        audioRecord = null;
        return buildWavFromBuffer();
    }

    public synchronized void cancel() {
        cancelled = true;
        recording = false;
        AudioRecord rec = audioRecord;
        audioRecord = null;
        if (rec != null) {
            try {
                rec.stop();
            } catch (Throwable ignored) {
            }
            try {
                rec.release();
            } catch (Throwable ignored) {
            }
        }
        Thread t = captureThread;
        captureThread = null;
        if (t != null) {
            try {
                t.join(500);
            } catch (InterruptedException ignored) {
            }
        }
        if (pcmBuffer != null) {
            pcmBuffer.reset();
        }
    }

    private byte[] buildWavFromBuffer() {
        byte[] pcm = pcmBuffer != null ? pcmBuffer.toByteArray() : new byte[0];
        return pcm16ToWav(pcm, SAMPLE_RATE);
    }

    private AudioRecord createAudioRecord(int source, int bufSize) {
        try {
            return new AudioRecord(
                    source,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
            );
        } catch (Throwable t) {
            return null;
        }
    }

    private static int computePeak(byte[] pcm, int len) {
        int peak = 0;
        for (int i = 0; i + 1 < len; i += 2) {
            int sample = (short) ((pcm[i] & 0xFF) | (pcm[i + 1] << 8));
            int abs = sample < 0 ? -sample : sample;
            if (abs > peak) peak = abs;
        }
        return peak;
    }

    public static byte[] pcm16ToWav(byte[] pcm, int sampleRate) {
        int dataLen = pcm != null ? pcm.length : 0;
        ByteBuffer hdr = ByteBuffer.allocate(44 + dataLen).order(ByteOrder.LITTLE_ENDIAN);
        hdr.put(new byte[]{'R', 'I', 'F', 'F'});
        hdr.putInt(36 + dataLen);
        hdr.put(new byte[]{'W', 'A', 'V', 'E'});
        hdr.put(new byte[]{'f', 'm', 't', ' '});
        hdr.putInt(16);
        hdr.putShort((short) 1);
        hdr.putShort((short) 1);
        hdr.putInt(sampleRate);
        hdr.putInt(sampleRate * 2);
        hdr.putShort((short) 2);
        hdr.putShort((short) 16);
        hdr.put(new byte[]{'d', 'a', 't', 'a'});
        hdr.putInt(dataLen);
        if (dataLen > 0) hdr.put(pcm);
        return hdr.array();
    }
}
