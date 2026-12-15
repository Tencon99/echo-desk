import re
from uuid import UUID, uuid5, NAMESPACE_URL
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from related import TABLES

TOPICS = {
    "产品设计": "设计 体验 产品 界面 交互 原型 需求 用户",
    "会议纪要": "会议 例会 评审 讨论 纪要 开会",
    "工作项目": "项目 客户 预算 合同 团队 方案 上线",
    "学习成长": "学习 面试 课程 读书 复习 考试",
    "生活随记": "旅行 健身 购物 早餐 晚餐 周末",
}


def init_notes(db):
    db.execute("ALTER TABLE entries ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false")
    db.execute("ALTER TABLE entries ADD COLUMN IF NOT EXISTS topic text NOT NULL DEFAULT ''")
    db.execute("ALTER TABLE entries ADD COLUMN IF NOT EXISTS source_ids uuid[]")
    db.execute(TABLES[1])


def listing(db):
    rows = db.execute("""SELECT e.*, voice.voice_id, voice.voice_transcript, voice.voice_summary
        FROM entries e
        LEFT JOIN LATERAL (
          SELECT r.id AS voice_id, r.transcript AS voice_transcript, a.result->>'summary' AS voice_summary
          FROM agent_runs a JOIN recordings r ON r.id=a.id
          WHERE a.state='done' AND (a.result->'ids') ? e.id::text
            AND e.id = (
              SELECT n.id FROM jsonb_array_elements_text(a.result->'ids') WITH ORDINALITY item(id, position)
              JOIN entries n ON n.id::text=item.id AND n.tool='note'
              ORDER BY item.position LIMIT 1
            )
          ORDER BY r.captured DESC LIMIT 1
        ) voice ON e.tool='note'
        ORDER BY e.pinned DESC, e.created DESC""").fetchall()
    for row in rows:
        voice_id = row.pop("voice_id")
        transcript = row.pop("voice_transcript")
        summary = row.pop("voice_summary")
        if voice_id:
            row["voice"] = {"id": voice_id, "transcript": transcript, "summary": summary}
    for row in rows:
        if row["tool"] == "note" and not row["topic"]:
            scores = {k: sum(w in row["body"] for w in v.split()) for k,v in TOPICS.items()}
            if any(scores.values()):
                row["suggestion"] = max(scores, key=scores.get)
    return rows


def tokens(body):
    words = re.findall(r'[一-鿿]+|[a-z]{3,}', body[:3000].lower())
    return {w[i:i+2] for w in words for i in range(len(w)-1) if not w.isascii()} | {
        w for w in words if w.isascii()}


class Edit(BaseModel):
    pinned: bool | None = None
    topic: str | None = Field(default=None, max_length=20)


def routes(connect):
    router = APIRouter(prefix="/api/notes")

    @router.post("/save-fusion/{draft}")
    def save_fusion(draft: UUID):
        with connect() as db:
            row=db.execute("SELECT result FROM agent_runs WHERE id=%s AND state='done' AND result->>'mode'='fuse'",(draft,)).fetchone()
            if not row:
                raise HTTPException(404,"找不到融合预览")
            result=row["result"]
            pair=sorted(UUID(r["id"]) for r in result["refs"])
            uid=uuid5(NAMESPACE_URL,f"echo:fused:{pair[0]}:{pair[1]}")
            db.execute("""INSERT INTO entries(id,tool,body,original,source_ids)
                VALUES(%s,'note',%s,%s,%s) ON CONFLICT DO NOTHING""",(uid,result["summary"],result["summary"],pair))
            return {"id":uid}

    @router.put("/{key}")
    def update(key: UUID, edit: Edit):
        with connect() as db:
            if not db.execute("""UPDATE entries SET pinned=coalesce(%s,pinned), topic=coalesce(%s,topic)
                WHERE id=%s AND tool='note'""", (edit.pinned, edit.topic and edit.topic.strip(), key)).rowcount:
                raise HTTPException(404, "找不到便签")
        return {"id": key}

    @router.get("/{key}/similar")
    def similar(key: UUID):
        with connect() as db:
            note = db.execute("SELECT body FROM entries WHERE id=%s AND tool='note'", (key,)).fetchone()
            if not note:
                raise HTTPException(404, "找不到便签")
            source = tokens(note["body"])
            matches = []
            for row in db.execute("""SELECT id,body FROM entries WHERE tool='note' AND id<>%s
                AND NOT EXISTS (SELECT 1 FROM echo_related_dismissals
                WHERE (a=%s AND b=id) OR (b=%s AND a=id)) ORDER BY created DESC LIMIT 200""",(key,key,key)):
                body = row["body"]
                if body.strip()==note["body"].strip():
                    matches.append((2,row["id"]))
                    continue
                other = tokens(body)
                overlap = len(source & other)
                score = overlap / max(1, len(source | other))
                if overlap >= 2 and score >= .08:
                    matches.append((score, row["id"]))
            return {"ids": [i for _,i in sorted(matches,reverse=True)[:3]]}

    @router.post("/{key}/merge/{other}")
    def merge(key: UUID, other: UUID):
        with connect() as db:
            pair = sorted([key, other])
            rows = db.execute("""SELECT body,topic FROM entries WHERE tool='note' AND id IN (%s,%s)
                ORDER BY created,id""",pair).fetchall()
            if len(rows) != 2:
                raise HTTPException(422,"请选择两条不同的便签")
            body = "\n\n".join(r["body"] for r in rows)
            if len(body)>16000:
                raise HTTPException(422,"合并后超过 16000 字，请分开保留")
            uid = uuid5(NAMESPACE_URL, f"echo:merge:{pair[0]}:{pair[1]}")
            topic = rows[0]["topic"] if rows[0]["topic"] == rows[1]["topic"] else ""
            db.execute("""INSERT INTO entries(id,tool,body,original,topic)
                VALUES (%s,'note',%s,%s,%s) ON CONFLICT DO NOTHING""",(uid,body,body,topic))
            return {"id":uid}

    return router
