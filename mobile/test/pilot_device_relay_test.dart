import 'dart:convert';
import 'dart:io';
import 'package:echo_desk/pilot_capture.dart';
import 'package:echo_desk/pilot_device_relay.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('rejects nonloopback and credentials embedded in endpoint', () {
    final secret = 'a' * 40;
    for (final address in [
      'http://192.168.1.1:18786',
      'http://local@127.0.0.1:18786',
      'http://127.0.0.1:18786?forward=true',
    ]) {
      expect(
        () => PilotDeviceRelay(Uri.parse(address), secret),
        throwsFormatException,
      );
    }
  });

  test(
    'valid WAV is saved with same ID before ack; repeated fetch is harmless',
    () async {
      final dir = await Directory.systemTemp.createTemp();
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() async {
        await server.close(force: true);
        await dir.delete(recursive: true);
      });
      const id = 'a5e9414d-f6dc-4ee7-9ccb-2e453134c667';
      final bytes = [
        ...ascii.encode('RIFF'),
        0,
        0,
        0,
        0,
        ...ascii.encode('WAVE'),
        ...List.filled(64, 0),
      ];
      final key = 'a' * 40;
      var acknowledgements = 0;
      var downloads = 0;
      server.listen((r) async {
        if (r.headers.value('authorization') != 'Bearer $key') {
          r.response.statusCode = 401;
        } else if (r.uri.path.endsWith('/ack')) {
          final item = (await PilotCapture.list(dir)).single;
          expect(item.id, id);
          expect(item.source, 'simulator_relay');
          expect(item.status, 'queued');
          expect(await item.clip.readAsBytes(), bytes);
          acknowledgements++;
          // Simulate loss before ACK completes, requiring a safe repeat.
          r.response.statusCode = acknowledgements == 1 ? 503 : 204;
        } else if (r.uri.path.endsWith(id)) {
          downloads++;
          r.response.add(bytes);
        } else {
          r.response.write(
            jsonEncode([
              {
                'id': id,
                'captured': '2026-12-15T08:00:00Z',
                'bytes': bytes.length,
              },
            ]),
          );
        }
        await r.response.close();
      });
      final relay = PilotDeviceRelay(
        Uri.parse('http://127.0.0.1:${server.port}'),
        key,
      );
      await expectLater(
        relay.collect(dir, active: () => true),
        throwsFormatException,
      );
      expect(await relay.collect(dir, active: () => true), 0);
      expect(downloads, 1);
      expect(acknowledgements, 2);
    },
  );
}
