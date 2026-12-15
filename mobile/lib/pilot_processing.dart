/// 小心区分「旧版本没有入口」与「请求是否已成功无法确认」。
class PilotProcessingUnavailable implements Exception {
  const PilotProcessingUnavailable();
}

class PilotProcessingSnapshot {
  PilotProcessingSnapshot._(
    this.id,
    this.status,
    this.remaining,
    this.retryable,
    this.error,
  );
  final String id;
  final String status;
  final int? remaining;
  final bool retryable;
  final String? error;

  factory PilotProcessingSnapshot.fromJson(
    String recordingId,
    Map<String, dynamic> json,
  ) {
    final status = json['status'];
    final remaining = json['remaining'];
    if (json['id'] != recordingId ||
        status is! String ||
        !const {
          'queued',
          'transcribing',
          'summarizing',
          'done',
          'failed',
        }.contains(status) ||
        remaining != null && (remaining is! int || remaining < 0)) {
      throw const FormatException('录音处理状态不完整');
    }
    return PilotProcessingSnapshot._(
      recordingId,
      status,
      remaining as int?,
      json['retryable'] == true,
      json['error'] as String?,
    );
  }
}

typedef ProcessOnServer =
    Future<PilotProcessingSnapshot?> Function(
      String id, {
      required bool submit,
      bool retry,
    });
