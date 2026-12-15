import 'dart:io';
import 'package:echo_desk/pilot_capture.dart';
import 'package:echo_desk/pilot_processing.dart';
import 'package:flutter_test/flutter_test.dart';

Future<PilotCapture> fixture() async {
  final directory = await Directory.systemTemp.createTemp();
  addTearDown(() => directory.delete(recursive: true));
  final file = await File(
    '${directory.path}/b9e0b863-8309-4c52-98da-dfbc05a1c391.wav',
  ).writeAsBytes([1, 2, 3]);
  final clip = PilotCapture(file);
  clip.job.enable(clip.id);
  return clip;
}

PilotProcessingSnapshot snapshot(
  String id,
  String status, {
  bool retryable = false,
}) => PilotProcessingSnapshot.fromJson(id, {
  'id': id,
  'status': status,
  'retryable': retryable,
});

void main() {
  test(
    'cloud acceptance survives lost response and polls at zero quota',
    () async {
      final recording = await fixture();
      var upload = 0, posts = 0, gets = 0;
      Future<void> sync(PilotCapture item, {required bool quota}) async {
        await item.synchronize(
          upload: () async {
            upload++;
          },
          active: () => true,
          canOrganize: () => quota,
          processOnServer: (id, {required submit, retry = false}) async {
            expect(id, recording.id);
            if (submit) {
              posts++;
              throw const SocketException('response lost after acceptance');
            }
            gets++;
            return snapshot(id, gets == 1 ? 'transcribing' : 'done');
          },
          transcribe: (_) async =>
              fail('durable mode never transcribes on App'),
          organize: (_, _) async =>
              fail('durable mode never calls Agent on App'),
        );
      }

      await expectLater(
        sync(recording, quota: true),
        throwsA(isA<SocketException>()),
      );
      final resumed = (await PilotCapture.list(recording.clip.parent)).single;
      expect(resumed.usesServer, isTrue);
      await sync(resumed, quota: false);
      expect(resumed.serverStatus, 'transcribing');
      await sync(resumed, quota: false);
      expect(resumed.status, 'done');
      expect([upload, posts, gets], [1, 1, 2]);
    },
  );

  test('only explicit old-endpoint 404 before acceptance falls back', () async {
    final recording = await fixture();
    var oldCalls = 0, transcripts = 0, attempts = 0;
    await recording.synchronize(
      upload: () async {},
      active: () => true,
      processOnServer: (id, {required submit, retry = false}) async {
        attempts++;
        expect(submit, isTrue);
        throw const PilotProcessingUnavailable();
      },
      transcribe: (_) async {
        transcripts++;
        return '保留原转写';
      },
      organize: (id, text) async {
        oldCalls++;
        expect(id, recording.id);
      },
    );
    expect([attempts, transcripts, oldCalls], [1, 1, 1]);
    expect(recording.status, 'done');
  });

  test(
    'terminal failure requires explicit retry and a lost retry cannot repeat POST',
    () async {
      final recording = await fixture();
      var posts = 0, gets = 0;
      Future<void> sync() => recording.synchronize(
        upload: () async {},
        active: () => true,
        processOnServer: (id, {required submit, retry = false}) async {
          if (!submit) {
            gets++;
            return snapshot(id, 'done');
          }
          posts++;
          if (retry) throw const SocketException('ack lost');
          return snapshot(id, 'failed', retryable: true);
        },
        transcribe: (_) async => fail('durable only'),
        organize: (_, _) async => fail('durable only'),
      );
      await sync();
      await sync();
      expect(posts, 1);
      expect(recording.serverRetryable, isTrue);
      recording.requestRetry();
      await expectLater(sync(), throwsA(isA<SocketException>()));
      await sync();
      expect(recording.status, 'done');
      expect([posts, gets], [2, 1]);
    },
  );
}
