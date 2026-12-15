import 'dart:io';
import 'package:echo_desk/pilot_capture.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'offline media survives, stable id survives retry, transcript reused',
    () async {
      final storage = await Directory.systemTemp.createTemp();
      addTearDown(() => storage.delete(recursive: true));
      final file = await File(
        '${storage.path}/b9e0b863-8309-4c52-98da-dfbc05a1c391.wav',
      ).writeAsBytes([1, 2, 3]);
      final clip = PilotCapture(file);
      var calls = 0, uploads = 0, attempts = 0;
      Future<void> go(PilotCapture c, {required bool network}) => c.synchronize(
        upload: () async {
          uploads++;
          if (!network) throw const SocketException('offline');
        },
        transcribe: (_) async {
          calls++;
          return '下周确认库存';
        },
        organize: (id, text) async {
          expect(id, clip.id);
          expect(text, '下周确认库存');
          if (++attempts == 1) throw const SocketException('lost response');
        },
        active: () => true,
      );
      await go(clip, network: true);
      expect(uploads, 0, reason: 'No job is sent before opt-in');
      clip.job.enable(clip.id);
      await expectLater(
        go(clip, network: false),
        throwsA(isA<SocketException>()),
      );
      await expectLater(
        go(clip, network: true),
        throwsA(isA<SocketException>()),
      );
      final reopened = (await PilotCapture.list(storage)).single;
      expect(await reopened.clip.readAsBytes(), [1, 2, 3]);
      expect(reopened.status, 'queued');
      await go(reopened, network: true);
      expect(reopened.status, 'done');
      expect(calls, 1);
      expect(attempts, 2, reason: 'Backend deduplicates this exact request ID');
      await go(reopened, network: true);
      expect(uploads, 2);
    },
  );

  test(
    'zero quota syncs raw audio and defers all AI until quota available',
    () async {
      final directory = await Directory.systemTemp.createTemp();
      addTearDown(() => directory.delete(recursive: true));
      final file = await File(
        '${directory.path}/b9e0b863-8309-4c52-98da-dfbc05a1c391.wav',
      ).writeAsBytes([1]);
      final clip = PilotCapture(file);
      clip.job.enable(clip.id);
      var stored = 0;
      await clip.synchronize(
        active: () => true,
        canOrganize: () => false,
        upload: () async {
          stored++;
        },
        transcribe: (_) async => fail('must not transcribe at zero'),
        organize: (_, _) async => fail('must not organize at zero'),
      );
      expect(stored, 1);
      expect(clip.isUploaded, isTrue);
      expect(clip.status, 'queued');
      final reopened = (await PilotCapture.list(directory)).single;
      await reopened.synchronize(
        active: () => true,
        canOrganize: () => true,
        upload: () async => fail('already stored'),
        transcribe: (_) async => 'test',
        organize: (id, _) async {
          expect(id, clip.id);
        },
      );
      expect(reopened.status, 'done');
    },
  );

  test('different account directory and pause never issue upload', () async {
    final storage = await Directory.systemTemp.createTemp();
    addTearDown(() => storage.delete(recursive: true));
    final owner = await Directory('${storage.path}/owner').create();
    final another = Directory('${storage.path}/other');
    final file = await File(
      '${owner.path}/b9e0b863-8309-4c52-98da-dfbc05a1c391.wav',
    ).writeAsBytes([1]);
    final clip = PilotCapture(file);
    clip.job.enable(clip.id);
    clip.job.disable();
    expect(await PilotCapture.list(another), isEmpty);
    await clip.synchronize(
      upload: () async => fail('paused upload'),
      transcribe: (_) async => fail('paused transcribe'),
      organize: (_, _) async => fail('paused organize'),
      active: () => true,
    );
  });
}
