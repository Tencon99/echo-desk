import 'dart:io';

import 'offline_queue.dart';
import 'pilot_processing.dart';

/// 隔离账号的本机录音：WAV 本身不依赖连接或登录会话。
class PilotCapture {
  PilotCapture(this.clip);
  final File clip;

  String get id => clip.uri.pathSegments.last.replaceAll('.wav', '');
  OfflineJob get job => OfflineJob(clip);
  bool get usesServer => job.read()?['processing_protocol'] == 'server';
  String? get serverStatus => job.read()?['processing_status'] as String?;
  bool get serverRetryable => job.read()?['processing_retryable'] == true;
  bool get retryRequested => job.read()?['processing_retry'] == true;
  String? get serverError => job.read()?['processing_error'] as String?;

  void requestRetry() {
    final current = job.read();
    if (current != null && serverRetryable && serverStatus == 'failed') {
      job.write({...current, 'processing_retry': true});
    }
  }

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
    ProcessOnServer? processOnServer,
  }) async {
    if (!active() || status != 'queued') return;
    if (!isUploaded) {
      await upload();
      if (!active()) return;
      final latest = job.read();
      if (latest == null || !clip.existsSync()) return;
      job.write({...latest, 'uploaded': true});
    }
    if (!active() || status != 'queued') return;
    final previous = job.read();
    if (previous == null) return;
    final canStart = canOrganize?.call() != false;
    if (processOnServer != null &&
        previous['processing_protocol'] != 'legacy' &&
        previous['text'] == null &&
        (canStart || usesServer)) {
      final isFirstAttempt = !usesServer;
      if (serverStatus == 'failed' && !retryRequested) return;
      // 保存路由选择后才发请求，进程退出时也不会降级重复执行。
      job.write({...previous, 'processing_protocol': 'server'});
      try {
        PilotProcessingSnapshot? snapshot;
        if (retryRequested && canStart) {
          // Consume this one explicit attempt before transport so a lost
          // retry response cannot automatically submit another retry.
          job.write({
            ...job.read()!,
            'processing_retry': false,
            'processing_status': 'queued',
          });
          snapshot = await processOnServer(id, submit: true, retry: true);
        } else if (!isFirstAttempt) {
          snapshot = await processOnServer(id, submit: false);
        }
        if (snapshot == null && canStart && active() && status == 'queued') {
          // 已确认过任务但 GET 暂时失效时不重新启动另一条流水线。
          if (serverStatus != null) return;
          snapshot = await processOnServer(id, submit: true);
        }
        if (snapshot == null || !active()) return;
        final current = job.read();
        if (current == null || !clip.existsSync() || current['id'] != id)
          return;
        job.write({
          ...current,
          'processing_status': snapshot.status,
          'processing_error': snapshot.error,
          'processing_retryable': snapshot.retryable,
          if (snapshot.status == 'done') 'state': 'done',
        });
        return;
      } on PilotProcessingUnavailable {
        // 仅首次提交明确返回框架 404 才使用旧接口。
        final current = job.read();
        if (!isFirstAttempt || current == null || !active()) rethrow;
        job.write({...current, 'processing_protocol': 'legacy'});
      }
    }
    if (!active() || !canStart || usesServer) return;
    // 旧端首次转写前也保留协议，防止中途升级把同一录音交给两套流水线。
    final fallback = job.read();
    if (fallback != null && fallback['state'] == 'queued') {
      job.write({...fallback, 'processing_protocol': 'legacy'});
    }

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
