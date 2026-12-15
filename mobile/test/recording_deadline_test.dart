import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:echo_desk/recording_deadline.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'accelerated deadline fires a single save callback; manual stop cancels',
    (t) async {
      final timer = RecordingDeadline(
        duration: const Duration(milliseconds: 80),
      );
      var stops = 0;
      timer.start(() => stops++);
      await t.pump(const Duration(milliseconds: 79));
      expect(stops, 0);
      await t.pump(const Duration(milliseconds: 1));
      expect(stops, 1);
      await t.pump(const Duration(seconds: 2));
      expect(stops, 1);
      timer.start(() => stops++);
      timer.cancel();
      await t.pump(const Duration(seconds: 2));
      expect(stops, 1);
    },
  );

  testWidgets('resuming after suspended clock expires exactly once', (t) async {
    var now = DateTime.utc(2026);
    final timer = RecordingDeadline(now: () => now);
    var stops = 0;
    timer.start(() => stops++);
    now = now.add(const Duration(minutes: 2, seconds: 1));
    timer.check();
    timer.check();
    await t.pump(const Duration(minutes: 3));
    expect(stops, 1);
  });

  test(
    'oversized delayed native WAV is trimmed to a valid exact PCM duration',
    () async {
      final dir = await Directory.systemTemp.createTemp();
      addTearDown(() => dir.delete(recursive: true));
      const hz = 8;
      const bytes = 3 * hz * 2;
      final wav = Uint8List(44 + bytes);
      final header = ByteData.sublistView(wav);
      for (final e in {0: 'RIFF', 8: 'WAVE', 12: 'fmt ', 36: 'data'}.entries) {
        wav.setRange(e.key, e.key + 4, ascii.encode(e.value));
      }
      for (final e in {
        4: wav.length - 8,
        16: 16,
        24: hz,
        28: hz * 2,
        40: bytes,
      }.entries) {
        header.setUint32(e.key, e.value, Endian.little);
      }
      for (final e in {20: 1, 22: 1, 32: 2, 34: 16}.entries) {
        header.setUint16(e.key, e.value, Endian.little);
      }
      final file = await File('${dir.path}/fixture.wav').writeAsBytes(wav);
      expect(
        await enforceWavDuration(file, const Duration(seconds: 2)),
        isTrue,
      );
      final clipped = await file.readAsBytes();
      final patched = ByteData.sublistView(clipped);
      expect(clipped.length, 44 + 2 * hz * 2);
      expect(patched.getUint32(4, Endian.little), clipped.length - 8);
      expect(patched.getUint32(40, Endian.little), 2 * hz * 2);
      expect(
        await enforceWavDuration(file, const Duration(seconds: 2)),
        isFalse,
      );
    },
  );
}
