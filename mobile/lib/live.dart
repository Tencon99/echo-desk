import 'dart:async';
import 'dart:io';
import 'dart:typed_data';
import 'dart:convert';
import 'dart:math';
import 'package:http/http.dart' as http;
import 'recording_deadline.dart';

// Mono, 16 kHz, signed 16-bit PCM. File writing never waits on transcription.
class LiveCapture {
  LiveCapture(this.path, this.host, this.notify);
  final String path, host;
  final void Function() notify;
  late final RandomAccessFile file;
  StreamSubscription<Uint8List>? sub;
  final levels = List<double>.filled(32, 0, growable: true);
  int size = 0, window = 0;
  double energy = 0;
  final pending = BytesBuilder(copy: true);
  bool active = true, busy = false, paused = false;
  String transcript = '', status = '正在聆听…';
  Uint8List header() {
    final bytes = Uint8List(44);
    final d = ByteData.sublistView(bytes);
    bytes.setRange(0, 4, ascii.encode('RIFF'));
    bytes.setRange(8, 16, ascii.encode('WAVEfmt '));
    bytes.setRange(36, 40, ascii.encode('data'));
    for (final e in {
      4: size + 36,
      16: 16,
      24: 16000,
      28: 32000,
      40: size,
    }.entries) {
      d.setUint32(e.key, e.value, Endian.little);
    }
    for (final e in {20: 1, 22: 1, 32: 2, 34: 16}.entries) {
      d.setUint16(e.key, e.value, Endian.little);
    }
    return bytes;
  }

  void listen(Stream<Uint8List> stream) {
    file = File(path).openSync(mode: FileMode.write);
    file.writeFromSync(header());
    sub = stream.listen(
      add,
      onError: (_) {
        status = '收音中断，请结束并检查录音';
        notify();
      },
    );
  }

  void add(Uint8List bytes) {
    if (!active || paused) return;
    final remaining = voiceNoteLimit.inSeconds * 32000 - size;
    if (remaining <= 0) return;
    if (bytes.length > remaining)
      bytes = Uint8List.sublistView(bytes, 0, remaining);
    file.writeFromSync(bytes);
    size += bytes.length;
    if (pending.length < 320000) pending.add(bytes);
    final data = ByteData.sublistView(bytes);
    for (int i = 0; i + 1 < bytes.length; i += 2) {
      final v = data.getInt16(i, Endian.little) / 32768;
      energy += v * v;
      if (++window == 1280) {
        levels.removeAt(0);
        levels.add(min(1, sqrt(energy / window) * 7));
        window = 0;
        energy = 0;
        notify();
      }
    }
    if (!busy && pending.length >= 128000) unawaited(send());
  }

  Future<void> send() async {
    busy = true;
    try {
      final r = await http
          .post(
            Uri.parse('$host/api/live'),
            headers: {'X-Echo-Upload': '1'},
            body: pending.takeBytes(),
          )
          .timeout(const Duration(seconds: 35));
      if (r.statusCode != 200) throw Exception();
      final text = jsonDecode(utf8.decode(r.bodyBytes))['transcript'] as String;
      transcript += text;
      status = text.isEmpty ? '等待语音…' : '边录边转';
    } catch (_) {
      status = '实时转写暂不可用，录音仍在继续';
    } finally {
      busy = false;
      if (active) notify();
    }
  }

  void close() {
    if (!active) return;
    active = false;
    sub?.cancel();
    if (sub != null) {
      file.setPositionSync(0);
      file.writeFromSync(header());
      file.closeSync();
    }
  }
}
