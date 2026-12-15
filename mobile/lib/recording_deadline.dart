import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

const voiceNoteLimit = Duration(minutes: 2);

/// One deadline per take. Cancel before a manual stop or disposal.
class RecordingDeadline {
  RecordingDeadline({this.duration = voiceNoteLimit, DateTime Function()? now})
    : _now = now ?? DateTime.now;

  final Duration duration;
  final DateTime Function() _now;
  Timer? _timer;
  DateTime? _endsAt;
  void Function()? _stop;

  void start(void Function() stop) {
    cancel();
    _stop = stop;
    _endsAt = _now().add(duration);
    _timer = Timer(duration, _expire);
  }

  void check() {
    final end = _endsAt;
    if (end != null && !_now().isBefore(end)) _expire();
  }

  void _expire() {
    final action = _stop;
    cancel();
    action?.call();
  }

  void cancel() {
    _timer?.cancel();
    _timer = null;
    _endsAt = null;
    _stop = null;
  }
}

/// Backup for a delayed app timer: truncate native mono PCM WAV to the
/// configured sample budget without changing shorter recordings.
Future<bool> enforceWavDuration(
  File file, [
  Duration max = voiceNoteLimit,
]) async {
  final handle = await file.open(mode: FileMode.append);
  try {
    final length = await handle.length();
    if (length < 44) return false;
    await handle.setPosition(0);
    final riff = await handle.read(12);
    if (String.fromCharCodes(riff.sublist(0, 4)) != 'RIFF' ||
        String.fromCharCodes(riff.sublist(8, 12)) != 'WAVE') {
      throw const FormatException('录音格式不正确');
    }
    int? rate, alignment;
    var offset = 12;
    while (offset + 8 <= length) {
      await handle.setPosition(offset);
      final chunk = await handle.read(8);
      final tag = String.fromCharCodes(chunk.sublist(0, 4));
      final size = ByteData.sublistView(chunk).getUint32(4, Endian.little);
      final content = offset + 8;
      if (content + size > length) throw const FormatException('录音文件不完整');
      if (tag == 'fmt ' && size >= 16) {
        final format = ByteData.sublistView(await handle.read(16));
        if (format.getUint16(0, Endian.little) != 1) {
          throw const FormatException('录音不是 PCM 音频');
        }
        rate = format.getUint32(4, Endian.little);
        alignment = format.getUint16(12, Endian.little);
      }
      if (tag == 'data' &&
          rate != null &&
          alignment != null &&
          alignment > 0 &&
          rate > 0) {
        final samples =
            max.inMicroseconds * rate ~/ Duration.microsecondsPerSecond;
        final cap = samples * alignment;
        if (size <= cap) return false;
        final end = content + cap + (cap & 1);
        final bytes = ByteData(4);
        await handle.setPosition(offset + 4);
        bytes.setUint32(0, cap, Endian.little);
        await handle.writeFrom(bytes.buffer.asUint8List());
        await handle.setPosition(4);
        bytes.setUint32(0, end - 8, Endian.little);
        await handle.writeFrom(bytes.buffer.asUint8List());
        await handle.truncate(end);
        await handle.flush();
        return true;
      }
      offset = content + size + (size & 1);
    }
    throw const FormatException('录音没有 PCM 数据');
  } finally {
    await handle.close();
  }
}
