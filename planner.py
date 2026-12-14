import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.neighbors import KNeighborsClassifier
from sklearn.pipeline import make_pipeline

ZONE = ZoneInfo("Asia/Shanghai")
examples = {
    "get_todos": ["我还有什么没做", "列出我的任务", "查看待办", "有哪些待办", "今天要做什么"],
    "search_notes": ["查一下历史笔记", "帮我找找之前的记录", "搜索笔记", "查找会议记录"],
    "create_todo": ["添加待办", "帮我加个任务", "我要完成", "加入待办清单", "记得要做"],
    "create_reminder": ["到时候叫我", "通知我", "提醒我", "设置闹钟"],
}
pairs = [(s, k) for k, texts in examples.items() for s in texts]
x, y = zip(*pairs)
model = make_pipeline(TfidfVectorizer(analyzer="char", ngram_range=(1, 3)),
                      KNeighborsClassifier(n_neighbors=1, metric="cosine")).fit(x, y)


def due_time(text, now):
    relative = re.search(r"(\d{1,4})\s*(分钟|小时)后", text)
    if relative and int(relative[1]):
        return now + timedelta(minutes=int(relative[1]) * (60 if relative[2] == "小时" else 1))
    match = re.search(r"(\d{1,2})(?:[:：](\d{2})|点(?:(\d{1,2})分?|半)?)", text)
    if match:
        hour = int(match[1])
        if re.search("下午|晚上", text) and hour < 12:
            hour += 12
        minute = int(match[2] or match[3] or (30 if "半" in match[0] else 0))
        if hour < 24 and minute < 60:
            days = 2 if "后天" in text else int("明天" in text)
            due = now.replace(hour=hour, minute=minute, second=0, microsecond=0) + timedelta(days=days)
            if due > now:
                return due
    raise HTTPException(422, "请用未来的时间，例如「明天上午9点提醒我发方案」或「10分钟后提醒我休息」。")


def plan(text):
    text = text.strip()
    if not text:
        raise HTTPException(422, "请先输入内容")
    for prefix, tool in [("记录", "note"), ("搜索", "search_notes"), ("查看待办", "get_todos"),
                         ("添加待办", "create_todo"), ("待办", "create_todo"), ("提醒", "create_reminder")]:
        if text.startswith(prefix):
            break
    else:
        distances, _ = model[-1].kneighbors(model[0].transform([text]))
        tool = str(model.predict([text])[0]) if distances[0][0] < 0.58 else "note"
        if "提醒我" in text:
            tool = "create_reminder"
    body = re.sub(r"^(记录|搜索|添加待办|待办|帮我找找|查找|查一下|帮我加个任务)[ ：:]*", "", text)
    if not body:
        raise HTTPException(422, "请补充具体内容")
    due = due_time(text, datetime.now(ZONE)) if tool == "create_reminder" else None
    return tool, body, due
