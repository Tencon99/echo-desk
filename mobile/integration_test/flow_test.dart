import "package:flutter/material.dart" show TextField;
import 'package:echo_desk/main.dart' as app;
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('速记、检索与本机录音', (tester) async {
    expect(app.host, 'http://127.0.0.1:8766');
    app.main();
    await tester.pumpAndSettle();
    await tester.tap(find.text('待办').first);
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), '检查样机');
    await tester.tap(find.text('添加待办'));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 2));
    expect(find.text('检查样机'), findsWidgets);
    await tester.tap(find.text('记录').last);
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), '样机');
    await tester.pumpAndSettle();
    expect(find.text('检查样机'), findsWidgets);
    await tester.tap(find.text('录音').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('开始录音'));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 3));
    await tester.tap(find.text('暂停录音'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('继续录音'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('结束并保存'));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('转成文字'), findsWidgets);
  });
}
