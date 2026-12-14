import 'dart:io';
import 'package:flutter/material.dart';
import 'package:file_picker/file_picker.dart';
import 'package:http/http.dart' as http;
import 'package:echo_desk/main.dart' as app;
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

class SamplePicker extends FilePicker {
  @override
  Future<FilePickerResult?> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    bool allowCompression = true,
    int compressionQuality = 30,
    bool allowMultiple = false,
    bool withData = false,
    bool withReadStream = false,
    bool lockParentWindow = false,
    bool readSequential = false,
  }) async {
    final data = await http.readBytes(
      Uri.parse('http://127.0.0.1:8769/sample.wav'),
    );
    final f = await File(
      '${Directory.systemTemp.path}/sample.wav',
    ).writeAsBytes(data);
    return FilePickerResult([
      PlatformFile(name: '讨论录音.wav', path: f.path, size: data.length),
    ]);
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('导入样例，播放，转成文字，生成摘要与待办', (tester) async {
    expect(app.host, 'http://127.0.0.1:8766');
    FilePicker.platform = SamplePicker();
    app.main();
    await tester.pumpAndSettle();
    Future<void> until(Finder target) async {
      for (int i = 0; i < 120 && target.evaluate().isEmpty; i++) {
        await tester.pump(const Duration(seconds: 1));
      }
      expect(target, findsWidgets);
    }

    await tester.tap(find.text('导入音频').first);
    await until(find.text('讨论录音.wav'));
    await tester.pump(const Duration(seconds: 1));
    await tester.tap(find.byIcon(Icons.play_circle).first);
    await until(find.byIcon(Icons.stop_circle));
    await tester.tap(find.byIcon(Icons.stop_circle).first);
    await tester.pump(const Duration(seconds: 1));
    await tester.tap(find.text('转成文字').first);
    await until(find.text('保存笔记'));
    final text = tester
        .widget<TextField>(find.byType(TextField).first)
        .controller!
        .text;
    expect(text, contains('开会'));
    await tester.tap(find.text('整理摘要与待办'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认'));
    await until(find.text('点选摘要或待办，编辑后保存'));
    await tester.pump(const Duration(seconds: 1));
    expect(find.byIcon(Icons.add_task), findsWidgets);
    await tester.tap(find.byIcon(Icons.add_task).first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('添加待办'));
    await tester.pumpAndSettle();
    await until(find.text('待办已保存'));
    expect(find.text('查看上次摘要与待办'), findsOneWidget);
  });
}
