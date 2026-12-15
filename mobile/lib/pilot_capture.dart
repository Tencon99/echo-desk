import 'dart:io';

import 'offline_queue.dart';

/// 隔离账号的本机录音：WAV 本身不依赖连接或登录会话。
class PilotCapture {
  PilotCapture(this.clip);
  final File clip;

  String get id => clip.uri.pathSegments.last.replaceAll('.wav', '');
  OfflineJob get job => OfflineJob(clip);
  bool get isUploaded => job.read()?['uploaded'] == true;
  String? get source => job.read()?['source'] as String?;
  String? get status {
    try {
      return job.read()?['state'] as String?;
    } on FormatException {
      return 'invalid';
    }
  }

  // 先保证音频跨端可播放，再执行可选的转写与整理。
  Future<void> synchronize({
    required Future<void> Function() upload,
    required ClipTranscriber transcribe,
    required ClipOrganizer organize,
    required bool Function() active,
    bool Function()? canOrganize,
  }) async {
    if (!active() || status != 'queued') return;
    if (!isUploaded) {
      await upload();
      if (!active()) return;
      final latest = job.read();
      if (latest == null || !clip.existsSync()) return;
      job.write({...latest, 'uploaded': true});
    }
    if (!active() || canOrganize?.call() == false) return;
    await job.process(
      (file) async {
        if (!active()) throw StateError('会话已切换');
        return transcribe(file);
      },
      (id, text) async {
        if (!active()) throw StateError('会话已切换');
        await organize(id, text);
      },
    );
  }

  static Future<List<PilotCapture>> list(Directory dir) async {
    if (!await dir.exists()) return [];
    final pattern = RegExp(r'^[0-9a-f-]{36}\.wav$');
    final captures = await dir
        .list(followLinks: false)
        .where((f) => f is File && pattern.hasMatch(f.uri.pathSegments.last))
        .cast<File>()
        .map(PilotCapture.new)
        .toList();
    captures.sort(
      (a, b) => b.clip.lastModifiedSync().compareTo(a.clip.lastModifiedSync()),
    );
    return captures;
  }
}
