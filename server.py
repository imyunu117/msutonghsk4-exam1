#!/usr/bin/env python3
"""Backend server cho hệ thống thi và chấm bài Khẩu ngữ tiếng Trung."""

import csv
import io
import json
import os
import re
import secrets
import shutil
import sqlite3
import threading
import urllib.parse
from datetime import datetime, timezone, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
ASSETS_DIR = os.path.join(BASE_DIR, "assets")
DATA_DIR = os.path.join(BASE_DIR, "data")
UPLOADS_DIR = os.path.join(DATA_DIR, "uploads")
RECORDINGS_DIR = os.path.join(DATA_DIR, "recordings")
DB_PATH = os.path.join(DATA_DIR, "exam.db")
CONFIG_PATH = os.path.join(BASE_DIR, "exam_config.json")

TEACHER_PIN = os.environ.get("TEACHER_PIN", "123456")
VN_TZ = timezone(timedelta(hours=7))

DB_LOCK = threading.Lock()

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".webm": "audio/webm",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
}


def now_iso() -> str:
    return datetime.now(VN_TZ).strftime("%Y-%m-%d %H:%M:%S")


def load_exam_config() -> dict:
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def get_public_exam_config() -> dict:
    cfg = load_exam_config()
    for part in cfg.get("parts", []):
        for q in part.get("questions", []):
            q.pop("teacher_script", None)
            q.pop("teacher_rubric", None)
    return cfg


def get_question_map() -> dict:
    cfg = load_exam_config()
    qmap = {}
    for part in cfg.get("parts", []):
        for q in part.get("questions", []):
            qmap[q["id"]] = q
    return qmap


def ext_from_mime(mime: str) -> str:
    m = (mime or "").lower().split(";")[0].strip()
    mapping = {
        "audio/webm": ".webm",
        "video/webm": ".webm",
        "audio/mp4": ".m4a",
        "audio/x-m4a": ".m4a",
        "audio/aac": ".m4a",
        "audio/ogg": ".ogg",
        "application/ogg": ".ogg",
        "audio/wav": ".wav",
        "audio/wave": ".wav",
        "audio/mpeg": ".mp3",
    }
    return mapping.get(m, ".webm")


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=15, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def init_storage():
    os.makedirs(UPLOADS_DIR, exist_ok=True)
    os.makedirs(RECORDINGS_DIR, exist_ok=True)
    with DB_LOCK:
        conn = get_db()
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS submissions (
                    id TEXT PRIMARY KEY,
                    code TEXT UNIQUE NOT NULL,
                    student_name TEXT NOT NULL,
                    student_class TEXT NOT NULL,
                    student_note TEXT DEFAULT '',
                    duration_seconds INTEGER DEFAULT 0,
                    part_notes_json TEXT DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'submitted',
                    total_score REAL DEFAULT NULL,
                    max_score REAL DEFAULT 100,
                    overall_feedback TEXT DEFAULT '',
                    graded_by TEXT DEFAULT '',
                    submitted_at TEXT NOT NULL,
                    graded_at TEXT DEFAULT NULL
                );

                CREATE TABLE IF NOT EXISTS answers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    submission_id TEXT NOT NULL,
                    question_id TEXT NOT NULL,
                    audio_filename TEXT DEFAULT '',
                    audio_mime TEXT DEFAULT '',
                    recording_seconds INTEGER DEFAULT 0,
                    play_count INTEGER DEFAULT 0,
                    score REAL DEFAULT NULL,
                    max_score REAL DEFAULT 20,
                    teacher_comment TEXT DEFAULT '',
                    UNIQUE(submission_id, question_id),
                    FOREIGN KEY(submission_id) REFERENCES submissions(id) ON DELETE CASCADE
                );
                """
            )
            conn.commit()
        finally:
            conn.close()


def generate_code(conn: sqlite3.Connection) -> str:
    for _ in range(20):
        num = secrets.randbelow(9000) + 1000
        code = f"KN-{num}"
        row = conn.execute("SELECT 1 FROM submissions WHERE code = ?", (code,)).fetchone()
        if not row:
            return code
    return f"KN-{secrets.token_hex(3).upper()}"


class ExamHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Giữ log gọn dễ theo dõi
        print(f"[{now_iso()}] {self.address_string()} - {fmt % args}")

    def send_json(self, status: int, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 10 * 1024 * 1024:
            return None
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def is_teacher_authorized(self, query_params=None) -> bool:
        pin = self.headers.get("X-Teacher-Pin", "").strip()
        if not pin and query_params:
            pin = (query_params.get("pin") or [""])[0].strip()
        return secrets.compare_digest(pin, TEACHER_PIN)

    def serve_file(self, file_path: str, content_type: str = None, no_cache: bool = False):
        if not os.path.isfile(file_path):
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy tệp"})
            return

        ext = os.path.splitext(file_path)[1].lower()
        ctype = content_type or MIME_TYPES.get(ext, "application/octet-stream")
        file_size = os.path.getsize(file_path)
        range_header = self.headers.get("Range")

        if range_header and range_header.startswith("bytes="):
            m = re.match(r"bytes=(\d*)-(\d*)", range_header)
            if m:
                start_str, end_str = m.groups()
                start = int(start_str) if start_str else 0
                end = int(end_str) if end_str else file_size - 1
                end = min(end, file_size - 1)
                if start > end or start >= file_size:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                chunk_len = end - start + 1
                self.send_response(HTTPStatus.PARTIAL_CONTENT)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                self.send_header("Content-Length", str(chunk_len))
                self.send_header("Accept-Ranges", "bytes")
                if no_cache:
                    self.send_header("Cache-Control", "no-store")
                self.end_headers()
                with open(file_path, "rb") as f:
                    f.seek(start)
                    remaining = chunk_len
                    while remaining > 0:
                        buf = f.read(min(65536, remaining))
                        if not buf:
                            break
                        self.wfile.write(buf)
                        remaining -= len(buf)
                return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(file_size))
        self.send_header("Accept-Ranges", "bytes")
        if no_cache:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        with open(file_path, "rb") as f:
            while True:
                buf = f.read(65536)
                if not buf:
                    break
                self.wfile.write(buf)

    def safe_join(self, root: str, rel_path: str):
        clean = os.path.normpath(urllib.parse.unquote(rel_path)).lstrip("/\\")
        if clean.startswith("..") or os.path.isabs(clean):
            return None
        full = os.path.abspath(os.path.join(root, clean))
        if not full.startswith(os.path.abspath(root) + os.sep):
            return None
        return full

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/" or path == "/index.html":
            self.serve_file(os.path.join(STATIC_DIR, "index.html"), no_cache=True)
            return
        if path == "/teacher" or path == "/teacher.html":
            self.serve_file(os.path.join(STATIC_DIR, "teacher.html"), no_cache=True)
            return
        if path == "/results" or path == "/results.html":
            self.serve_file(os.path.join(STATIC_DIR, "results.html"), no_cache=True)
            return

        if path.startswith("/static/"):
            target = self.safe_join(STATIC_DIR, path[len("/static/"):])
            if not target:
                self.send_json(HTTPStatus.FORBIDDEN, {"error": "Đường dẫn không hợp lệ"})
                return
            self.serve_file(target, no_cache=True)
            return

        if path.startswith("/assets/"):
            target = self.safe_join(ASSETS_DIR, path[len("/assets/"):])
            if not target:
                self.send_json(HTTPStatus.FORBIDDEN, {"error": "Đường dẫn không hợp lệ"})
                return
            self.serve_file(target)
            return

        if path == "/api/exam":
            self.send_json(HTTPStatus.OK, get_public_exam_config())
            return

        if path == "/api/results/lookup":
            self.handle_results_lookup(qs)
            return

        m_rec = re.match(r"^/api/recordings/([a-zA-Z0-9_-]+)/([a-zA-Z0-9_-]+)$", path)
        if m_rec:
            sub_id, q_id = m_rec.groups()
            self.handle_get_recording(sub_id, q_id)
            return

        if path == "/api/teacher/exam":
            if not self.is_teacher_authorized(qs):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Chưa xác thực giáo viên"})
                return
            self.send_json(HTTPStatus.OK, load_exam_config())
            return

        if path == "/api/teacher/submissions":
            if not self.is_teacher_authorized(qs):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Chưa xác thực giáo viên"})
                return
            self.handle_teacher_list_submissions(qs)
            return

        m_sub = re.match(r"^/api/teacher/submissions/([a-zA-Z0-9_-]+)$", path)
        if m_sub:
            if not self.is_teacher_authorized(qs):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Chưa xác thực giáo viên"})
                return
            self.handle_teacher_get_submission(m_sub.group(1))
            return

        if path == "/api/teacher/export.csv":
            if not self.is_teacher_authorized(qs):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Chưa xác thực giáo viên"})
                return
            self.handle_teacher_export_csv()
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy API"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/recordings":
            self.handle_upload_recording(qs)
            return

        if path == "/api/submissions":
            self.handle_create_submission()
            return

        if path == "/api/teacher/login":
            try:
                body = self.read_json_body() or {}
            except Exception:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Dữ liệu không hợp lệ"})
                return
            pin = str(body.get("pin", "")).strip()
            if secrets.compare_digest(pin, TEACHER_PIN):
                self.send_json(HTTPStatus.OK, {"ok": True})
            else:
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Mã PIN giáo viên không đúng"})
            return

        m_grade = re.match(r"^/api/teacher/submissions/([a-zA-Z0-9_-]+)/grade$", path)
        if m_grade:
            if not self.is_teacher_authorized(qs):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Chưa xác thực giáo viên"})
                return
            self.handle_teacher_grade(m_grade.group(1))
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy API"})

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        m_sub = re.match(r"^/api/teacher/submissions/([a-zA-Z0-9_-]+)$", path)
        if m_sub:
            if not self.is_teacher_authorized(qs):
                self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Chưa xác thực giáo viên"})
                return
            sub_id = m_sub.group(1)
            with DB_LOCK:
                conn = get_db()
                try:
                    cur = conn.execute("DELETE FROM submissions WHERE id = ?", (sub_id,))
                    conn.commit()
                    if cur.rowcount == 0:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy bài nộp"})
                        return
                finally:
                    conn.close()
            rec_dir = os.path.join(RECORDINGS_DIR, sub_id)
            if os.path.isdir(rec_dir):
                shutil.rmtree(rec_dir, ignore_errors=True)
            self.send_json(HTTPStatus.OK, {"ok": True})
            return
        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy API"})

    def handle_upload_recording(self, qs):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 50 * 1024 * 1024:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Kích thước file ghi âm không hợp lệ (tối đa 50MB)"})
            return

        mime = self.headers.get("Content-Type", "audio/webm").split(";")[0].strip()
        ext = ext_from_mime(mime)
        file_id = f"{secrets.token_hex(12)}{ext}"
        dest = os.path.join(UPLOADS_DIR, file_id)

        remaining = length
        with open(dest, "wb") as f:
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                f.write(chunk)
                remaining -= len(chunk)

        self.send_json(HTTPStatus.OK, {"file_id": file_id, "mime": mime, "size": length})

    def handle_create_submission(self):
        try:
            body = self.read_json_body()
        except Exception:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON không hợp lệ"})
            return

        if not isinstance(body, dict):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Dữ liệu trống"})
            return

        student_name = str(body.get("student_name", "")).strip()
        student_class = str(body.get("student_class", "")).strip()
        student_note = str(body.get("student_note", "")).strip()
        duration_seconds = int(body.get("duration_seconds") or 0)
        part_notes = body.get("part_notes") or {}
        answers = body.get("answers") or []

        if not student_name or not student_class:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Vui lòng nhập đầy đủ Họ tên và Lớp"})
            return

        qmap = get_question_map()
        sub_id = f"sub_{secrets.token_hex(8)}"
        sub_dir = os.path.join(RECORDINGS_DIR, sub_id)
        os.makedirs(sub_dir, exist_ok=True)
        submitted_at = now_iso()

        max_total = sum(q.get("max_score", 20) for q in qmap.values())
        ans_by_qid = {a.get("question_id"): a for a in answers if isinstance(a, dict)}

        with DB_LOCK:
            conn = get_db()
            try:
                code = generate_code(conn)
                conn.execute(
                    """
                    INSERT INTO submissions
                    (id, code, student_name, student_class, student_note, duration_seconds, part_notes_json, status, max_score, submitted_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?)
                    """,
                    (
                        sub_id,
                        code,
                        student_name,
                        student_class,
                        student_note,
                        duration_seconds,
                        json.dumps(part_notes, ensure_ascii=False),
                        max_total,
                        submitted_at,
                    ),
                )

                for qid, qinfo in qmap.items():
                    a = ans_by_qid.get(qid, {})
                    file_id = os.path.basename(str(a.get("file_id") or ""))
                    mime = str(a.get("mime") or "")
                    rec_sec = int(a.get("recording_seconds") or 0)
                    play_cnt = int(a.get("play_count") or 0)
                    final_filename = ""
                    if file_id:
                        src = os.path.join(UPLOADS_DIR, file_id)
                        if os.path.isfile(src):
                            ext = os.path.splitext(file_id)[1] or ext_from_mime(mime)
                            final_filename = f"{qid}{ext}"
                            shutil.move(src, os.path.join(sub_dir, final_filename))

                    conn.execute(
                        """
                        INSERT INTO answers
                        (submission_id, question_id, audio_filename, audio_mime, recording_seconds, play_count, max_score)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            sub_id,
                            qid,
                            final_filename,
                            mime,
                            rec_sec,
                            play_cnt,
                            qinfo.get("max_score", 20),
                        ),
                    )
                conn.commit()
            finally:
                conn.close()

        self.send_json(
            HTTPStatus.CREATED,
            {
                "submission_id": sub_id,
                "code": code,
                "student_name": student_name,
                "student_class": student_class,
                "submitted_at": submitted_at,
            },
        )

    def handle_get_recording(self, sub_id: str, q_id: str):
        with DB_LOCK:
            conn = get_db()
            try:
                row = conn.execute(
                    "SELECT audio_filename, audio_mime FROM answers WHERE submission_id = ? AND question_id = ?",
                    (sub_id, q_id),
                ).fetchone()
            finally:
                conn.close()

        if not row or not row["audio_filename"]:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không có file ghi âm cho câu này"})
            return

        file_path = os.path.join(RECORDINGS_DIR, sub_id, os.path.basename(row["audio_filename"]))
        self.serve_file(file_path, content_type=row["audio_mime"] or None, no_cache=True)

    def handle_results_lookup(self, qs):
        code = (qs.get("code") or [""])[0].strip().upper()
        name = (qs.get("name") or [""])[0].strip()
        sclass = (qs.get("class") or [""])[0].strip()

        with DB_LOCK:
            conn = get_db()
            try:
                if code:
                    rows = conn.execute(
                        "SELECT * FROM submissions WHERE UPPER(code) = ? ORDER BY submitted_at DESC",
                        (code,),
                    ).fetchall()
                elif name and sclass:
                    rows = conn.execute(
                        """
                        SELECT * FROM submissions
                        WHERE LOWER(TRIM(student_name)) LIKE LOWER(?)
                          AND LOWER(TRIM(student_class)) LIKE LOWER(?)
                        ORDER BY submitted_at DESC
                        """,
                        (f"%{name}%", f"%{sclass}%"),
                    ).fetchall()
                elif name:
                    rows = conn.execute(
                        "SELECT * FROM submissions WHERE LOWER(TRIM(student_name)) LIKE LOWER(?) ORDER BY submitted_at DESC",
                        (f"%{name}%",),
                    ).fetchall()
                else:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Nhập mã bài nộp hoặc Tên + Lớp để tra cứu"})
                    return

                results = []
                for s in rows:
                    ans_rows = conn.execute(
                        "SELECT * FROM answers WHERE submission_id = ? ORDER BY id ASC",
                        (s["id"],),
                    ).fetchall()
                    is_graded = s["status"] == "graded"
                    answers_out = []
                    for a in ans_rows:
                        answers_out.append(
                            {
                                "question_id": a["question_id"],
                                "has_audio": bool(a["audio_filename"]),
                                "audio_url": f"/api/recordings/{s['id']}/{a['question_id']}" if a["audio_filename"] else None,
                                "recording_seconds": a["recording_seconds"],
                                "max_score": a["max_score"],
                                "score": a["score"] if is_graded else None,
                                "teacher_comment": a["teacher_comment"] if is_graded else "",
                            }
                        )
                    results.append(
                        {
                            "id": s["id"],
                            "code": s["code"],
                            "student_name": s["student_name"],
                            "student_class": s["student_class"],
                            "duration_seconds": s["duration_seconds"],
                            "status": s["status"],
                            "submitted_at": s["submitted_at"],
                            "graded_at": s["graded_at"] if is_graded else None,
                            "graded_by": s["graded_by"] if is_graded else "",
                            "total_score": s["total_score"] if is_graded else None,
                            "max_score": s["max_score"],
                            "overall_feedback": s["overall_feedback"] if is_graded else "",
                            "answers": answers_out,
                        }
                    )
            finally:
                conn.close()

        self.send_json(HTTPStatus.OK, {"submissions": results})

    def handle_teacher_list_submissions(self, qs):
        sclass = (qs.get("class") or [""])[0].strip()
        status = (qs.get("status") or [""])[0].strip()
        q = (qs.get("q") or [""])[0].strip()

        with DB_LOCK:
            conn = get_db()
            try:
                sql = "SELECT * FROM submissions WHERE 1=1"
                params = []
                if sclass:
                    sql += " AND LOWER(TRIM(student_class)) = LOWER(?)"
                    params.append(sclass)
                if status in ("submitted", "graded"):
                    sql += " AND status = ?"
                    params.append(status)
                if q:
                    sql += " AND (LOWER(student_name) LIKE LOWER(?) OR LOWER(code) LIKE LOWER(?) OR LOWER(student_class) LIKE LOWER(?))"
                    like = f"%{q}%"
                    params.extend([like, like, like])
                sql += " ORDER BY submitted_at DESC"
                rows = conn.execute(sql, params).fetchall()

                all_rows = conn.execute("SELECT student_class, status, total_score FROM submissions").fetchall()
                classes = sorted({r["student_class"] for r in all_rows if r["student_class"]})
                total_count = len(all_rows)
                graded_count = sum(1 for r in all_rows if r["status"] == "graded")
                pending_count = total_count - graded_count
                graded_scores = [r["total_score"] for r in all_rows if r["status"] == "graded" and r["total_score"] is not None]
                avg_score = round(sum(graded_scores) / len(graded_scores), 1) if graded_scores else None

                items = []
                for r in rows:
                    ans_cnt = conn.execute(
                        "SELECT COUNT(*) AS cnt FROM answers WHERE submission_id = ? AND audio_filename != ''",
                        (r["id"],),
                    ).fetchone()["cnt"]
                    items.append(
                        {
                            "id": r["id"],
                            "code": r["code"],
                            "student_name": r["student_name"],
                            "student_class": r["student_class"],
                            "student_note": r["student_note"],
                            "duration_seconds": r["duration_seconds"],
                            "status": r["status"],
                            "total_score": r["total_score"],
                            "max_score": r["max_score"],
                            "submitted_at": r["submitted_at"],
                            "graded_at": r["graded_at"],
                            "graded_by": r["graded_by"],
                            "recorded_count": ans_cnt,
                        }
                    )
            finally:
                conn.close()

        self.send_json(
            HTTPStatus.OK,
            {
                "submissions": items,
                "classes": classes,
                "stats": {
                    "total": total_count,
                    "pending": pending_count,
                    "graded": graded_count,
                    "avg_score": avg_score,
                },
            },
        )

    def handle_teacher_get_submission(self, sub_id: str):
        with DB_LOCK:
            conn = get_db()
            try:
                s = conn.execute("SELECT * FROM submissions WHERE id = ?", (sub_id,)).fetchone()
                if not s:
                    self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy bài nộp"})
                    return
                ans_rows = conn.execute(
                    "SELECT * FROM answers WHERE submission_id = ? ORDER BY id ASC",
                    (sub_id,),
                ).fetchall()
            finally:
                conn.close()

        answers_out = []
        for a in ans_rows:
            answers_out.append(
                {
                    "question_id": a["question_id"],
                    "has_audio": bool(a["audio_filename"]),
                    "audio_url": f"/api/recordings/{sub_id}/{a['question_id']}" if a["audio_filename"] else None,
                    "recording_seconds": a["recording_seconds"],
                    "play_count": a["play_count"],
                    "score": a["score"],
                    "max_score": a["max_score"],
                    "teacher_comment": a["teacher_comment"] or "",
                }
            )

        self.send_json(
            HTTPStatus.OK,
            {
                "id": s["id"],
                "code": s["code"],
                "student_name": s["student_name"],
                "student_class": s["student_class"],
                "student_note": s["student_note"],
                "duration_seconds": s["duration_seconds"],
                "part_notes": json.loads(s["part_notes_json"] or "{}"),
                "status": s["status"],
                "total_score": s["total_score"],
                "max_score": s["max_score"],
                "overall_feedback": s["overall_feedback"] or "",
                "graded_by": s["graded_by"] or "",
                "submitted_at": s["submitted_at"],
                "graded_at": s["graded_at"],
                "answers": answers_out,
            },
        )

    def handle_teacher_grade(self, sub_id: str):
        try:
            body = self.read_json_body()
        except Exception:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON không hợp lệ"})
            return

        if not isinstance(body, dict):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Thiếu dữ liệu chấm điểm"})
            return

        publish = bool(body.get("publish", True))
        overall_feedback = str(body.get("overall_feedback", "")).strip()
        graded_by = str(body.get("graded_by", "")).strip() or "Giáo viên"
        ans_grades = body.get("answers") or []

        with DB_LOCK:
            conn = get_db()
            try:
                s = conn.execute("SELECT * FROM submissions WHERE id = ?", (sub_id,)).fetchone()
                if not s:
                    self.send_json(HTTPStatus.NOT_FOUND, {"error": "Không tìm thấy bài nộp"})
                    return

                for item in ans_grades:
                    qid = str(item.get("question_id", ""))
                    raw_score = item.get("score")
                    score = float(raw_score) if raw_score not in (None, "") else None
                    comment = str(item.get("teacher_comment", "")).strip()
                    conn.execute(
                        """
                        UPDATE answers
                        SET score = ?, teacher_comment = ?
                        WHERE submission_id = ? AND question_id = ?
                        """,
                        (score, comment, sub_id, qid),
                    )

                rows = conn.execute(
                    "SELECT score, max_score FROM answers WHERE submission_id = ?",
                    (sub_id,),
                ).fetchall()
                scored_vals = [r["score"] for r in rows if r["score"] is not None]
                total_score = round(sum(scored_vals), 2) if scored_vals else None
                max_score = sum(r["max_score"] for r in rows)

                new_status = "graded" if publish else s["status"]
                graded_at = now_iso() if publish else s["graded_at"]

                conn.execute(
                    """
                    UPDATE submissions
                    SET status = ?, total_score = ?, max_score = ?,
                        overall_feedback = ?, graded_by = ?, graded_at = ?
                    WHERE id = ?
                    """,
                    (new_status, total_score, max_score, overall_feedback, graded_by, graded_at, sub_id),
                )
                conn.commit()
            finally:
                conn.close()

        self.send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "status": new_status,
                "total_score": total_score,
                "max_score": max_score,
                "graded_at": graded_at,
            },
        )

    def handle_teacher_export_csv(self):
        with DB_LOCK:
            conn = get_db()
            try:
                subs = conn.execute("SELECT * FROM submissions ORDER BY submitted_at DESC").fetchall()
                all_ans = conn.execute("SELECT * FROM answers ORDER BY id ASC").fetchall()
            finally:
                conn.close()

        ans_map = {}
        for a in all_ans:
            ans_map.setdefault(a["submission_id"], {})[a["question_id"]] = a

        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow([
            "Mã bài",
            "Họ tên",
            "Lớp",
            "Thời gian nộp",
            "Thời lượng (giây)",
            "Trạng thái",
            "Câu 1",
            "Câu 2",
            "Câu 3",
            "Câu 4",
            "Câu 5",
            "Tổng điểm",
            "Điểm tối đa",
            "Nhận xét chung",
            "Giáo viên chấm",
            "Thời gian trả kết quả",
        ])

        for s in subs:
            amap = ans_map.get(s["id"], {})
            row = [
                s["code"],
                s["student_name"],
                s["student_class"],
                s["submitted_at"],
                s["duration_seconds"],
                "Đã trả kết quả" if s["status"] == "graded" else "Chờ chấm",
            ]
            for qid in ("q1", "q2", "q3", "q4", "q5"):
                a = amap.get(qid)
                row.append(a["score"] if (a and a["score"] is not None) else "")
            row.extend([
                s["total_score"] if s["total_score"] is not None else "",
                s["max_score"],
                s["overall_feedback"] or "",
                s["graded_by"] or "",
                s["graded_at"] or "",
            ])
            writer.writerow(row)

        csv_bytes = ("\ufeff" + output.getvalue()).encode("utf-8")
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="ket-qua-khau-ngu.csv"')
        self.send_header("Content-Length", str(len(csv_bytes)))
        self.end_headers()
        self.wfile.write(csv_bytes)


def main():
    init_storage()
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8765"))
    server = ThreadingHTTPServer((host, port), ExamHandler)
    print(f"Chinese Speaking Exam server running at http://localhost:{port}")
    print(f"Teacher dashboard: http://localhost:{port}/teacher (PIN: {TEACHER_PIN})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server...")
        server.server_close()


if __name__ == "__main__":
    main()
