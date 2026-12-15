import 'dart:io';

import 'package:echo_desk/offline_queue.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late Directory dir;
  late File clip;
  setUp(() {
    dir = Directory.systemTemp.createTempSync('echo-mobile-test');
    clip = File('${dir.path}/clip.wav')..writeAsBytesSync([1, 2]);
  });
  tearDown(() => dir.deleteSync(recursive: true));

  test(
    'default is local-only; failed Agent retries reuse saved text and ID',
    () async {
      var transcribes = 0;
      final payloads = <String>[];
      Future<String> transcribe(File f) async {
        transcribes++;
        expect(f.readAsBytesSync(), [1, 2]);
        return ' 样机周五评审 ';
      }

      Future<void> organize(String id, String text) async {
        payloads.add('$id:$text');
        if (payloads.length == 1) throw const SocketException('offline');
      }

      final original = OfflineJob(clip);
      expect(await original.process(transcribe, organize), false);
      original.enable('recording-id');
      await expectLater(
        original.process(transcribe, organize),
        throwsA(isA<SocketException>()),
      );
      final reopened = OfflineJob(clip);
      expect(reopened.read()?['state'], 'queued');
      expect(await reopened.process(transcribe, organize), true);
      expect(await reopened.process(transcribe, organize), false);
      expect(transcribes, 1);
      expect(payloads, ['recording-id:样机周五评审', 'recording-id:样机周五评审']);
      expect(reopened.read()?['state'], 'done');
      expect(clip.existsSync(), true);
    },
  );

  test(
    'opt-out survives restart, later opt-in retains same operation',
    () async {
      OfflineJob(clip).enable('first-id');
      OfflineJob(clip).disable();
      final restored = OfflineJob(clip);
      expect(
        await restored.process(
          (_) async => throw StateError('unexpected'),
          (_, _) async => throw StateError('unexpected'),
        ),
        false,
      );
      restored.enable('new-id');
      restored.resume();
      expect(restored.read()?['id'], 'first-id');
      expect(restored.read()?['state'], 'queued');
    },
  );

  test(
    'revocation while transcribing does not submit or restore permission',
    () async {
      final job = OfflineJob(clip)..enable('recording-id');
      expect(
        await job.process((_) async {
          job.disable();
          return '测试';
        }, (_, _) async => throw StateError('unexpected upload')),
        false,
      );
      expect(job.read()?['state'], 'disabled');
    },
  );

  test(
    'deletion while awaiting a submitted result does not re-create the file',
    () async {
      final job = OfflineJob(clip)..enable('recording-id');
      expect(
        await job.process((_) async => '测试', (_, _) async {
          await job.sidecar.delete();
          await clip.delete();
        }),
        true,
      );
      expect(job.read(), isNull);
    },
  );
}
