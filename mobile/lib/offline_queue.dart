import 'dart:convert';
import 'dart:io';

typedef ClipTranscriber = Future<String> Function(File clip);
typedef ClipOrganizer = Future<void> Function(String id, String text);

class OfflineJob {
  OfflineJob(this.clip);
  final File clip;
  File get sidecar => File('${clip.path}.echo-job.json');

  Map<String, dynamic>? read() {
    if (!sidecar.existsSync()) return null;
    return Map<String, dynamic>.from(jsonDecode(sidecar.readAsStringSync()));
  }

  void write(Map<String, dynamic> data) {
    final temporary = File('${sidecar.path}.tmp');
    temporary.writeAsStringSync(jsonEncode(data), flush: true);
    temporary.renameSync(sidecar.path);
  }

  void enable(String id, {String? source}) {
    if (read() == null) write({'id': id, 'state': 'queued', 'source': ?source});
  }

  void disable() {
    final data = read();
    if (data != null && data['state'] != 'done') {
      // Keep the original request ID: if the previous response was lost,
      // reenabling must not create a second Agent operation.
      write({...data, 'state': 'disabled'});
    }
  }

  void resume() {
    final data = read();
    if (data != null && data['state'] == 'disabled') {
      write({...data, 'state': 'queued'});
    }
  }

  Future<bool> process(
    ClipTranscriber transcribe,
    ClipOrganizer organize,
  ) async {
    final initial = read();
    if (initial == null || initial['state'] != 'queued') return false;
    final id = initial['id'] as String;
    final text = initial['text'] as String? ?? (await transcribe(clip)).trim();
    if (text.isEmpty) throw StateError('录音没有识别到文字');
    final latest = read();
    if (!clip.existsSync() ||
        latest == null ||
        latest['state'] != 'queued' ||
        latest['id'] != id) {
      return false;
    }
    if (latest['text'] == null) write({...latest, 'text': text});
    await organize(id, text);
    final completed = read();
    if (clip.existsSync() &&
        completed != null &&
        completed['id'] == id &&
        completed['state'] == 'queued') {
      write({...completed, 'state': 'done'});
    }
    return true;
  }
}
