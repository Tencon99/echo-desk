import 'package:flutter/material.dart';
import 'package:echo_desk/main.dart' as app;
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('网页整理的待办可在手机左滑完成', (tester) async {
    expect(app.host.startsWith('http://127.0.0.1:'), isTrue);
    expect(app.host.endsWith(':8765'), isFalse);
    app.main();
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 3));
    await tester.tap(find.text('记录').last);
    await tester.pumpAndSettle();
    expect(find.byType(Dismissible), findsOneWidget);
    final row = find.byType(Dismissible).first;
    expect(tester.widget<Checkbox>(find.byType(Checkbox).first).value, isFalse);
    await tester.drag(row, const Offset(-340, 0));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 2));
    expect(tester.widget<Checkbox>(find.byType(Checkbox).first).value, isTrue);
  });
}
