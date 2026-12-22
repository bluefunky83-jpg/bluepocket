#!/usr/bin/env python3
"""블루포켓 v0.4.11 UI 통합 검증 — 6차 수정 10건.

검증 항목(실제 앱 코드, 로컬 mock Apps Script):
  1. 회원명단 우상단 이번달회비 버튼 제거 → '이번 달 회비' 요약 카드가 기존 모달을 연다(동적 금액)
  2. 재실행 시 홈·현재 월, 다른 월 탭 진입 시 현재 월로 리셋(활성 탭 내 이동 유지·연도 경계)
  3. 월 이동 좌우 스와이프(화살표·세로 스크롤 유지·오작동 방지·1~12월 경계)
  4. 지출 카드 수정/삭제 아이콘 영수증 유무와 무관하게 오른쪽 끝 정렬
  5. 지출 카드 기본 접힘 아코디언(카드별 독립·내부 버튼 클릭 시 토글 방지)
  6. 회비 탭 연/월 전체 회비 수입 = 홈 총수입·월수입(정기+비정기+특별+기타 M00, 실제 입금일)
  7. 회원 변경 로그 직책만 기록(파트·이름·가입일 미기록)
  8. Durable outbox: 전송 전 영속화·전송 중 강제종료 복구·응답 유실·오프라인/수동 재시도만·
     동시 수정 직렬화·구버전 재시도 차단·중복 재시도 멱등·기존 pending 마이그레이션
  9. 영수증 교체: 교체 성공·구 캐시 무효화·구 파일 휴지통·실패 시 pending/기존 참조 보존·
     응답 유실 재사용·정리 실패·base 불일치 차단·타기기 새 파일
 10. 지출 부분 수정 보존·저장 실패 시 로컬 대기/서버 이전 상태 유지·재시도 반영
"""
import base64
import copy
import functools
import http.server
import io
import json
import pathlib
import shutil
import socket
import tempfile
import threading
import time

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def jpeg_data_url(color=(230, 120, 40), size=(1200, 800)):
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def make_receipt_file(path, color):
    Image.new("RGB", (1200, 800), color).save(str(path), format="JPEG", quality=92)


class Stale(Exception):
    pass


class MockApi:
    def __init__(self, fx):
        self.lock = threading.Lock()
        self.calls = []
        self.meta = copy.deepcopy(fx["meta"])
        self.settings = copy.deepcopy(fx.get("settings", {}))
        self.op_state = copy.deepcopy(fx.get("opState", {}))
        self.members = copy.deepcopy(fx["members"])
        self.events = copy.deepcopy(fx.get("events", []))
        self.payments = {p["id"]: copy.deepcopy(p) for p in fx.get("payments", [])}
        self.expense_rows = {}
        self.items = []
        self.receipt_ops = {}
        self.files = {}
        for fid, data in fx.get("receipt_files", {}).items():
            self.files[fid] = {"dataUrl": data, "trashed": False}
        for e in fx.get("expenses", []):
            self._store_expense(e)
        self.upload_created = 0
        self.uploads_by_expense = {}
        self.calls_by_action = {}
        self.receipt_state = {}
        self.legacy_receipt_ack = False
        # fault injection
        self.offline_all = False
        self.fail_counts = {}
        self.fail_predicates = {}
        self.response_lost_pred = None
        self.delays = {}
        self.fail_trash = False
        self.reject_empty_token = True

    def _store_expense(self, e):
        eid = e["id"]
        menus = e.get("menus") or []
        item_model = any(isinstance(m, dict) and "discount" in m and m.get("discount") is not None for m in menus)
        self.items = [it for it in self.items if it[0] != eid]
        seq = 1
        for m in menus:
            mseq = seq
            seq += 1
            self.items.append([eid, mseq, "menu", "", m.get("name", ""), int(m.get("unitPrice") or 0), int(m.get("qty") or 0),
                               int(m.get("discount") or 0) if item_model else ""])
            for o in (m.get("options") or []):
                self.items.append([eid, seq, "option", mseq, o.get("name", ""), int(o.get("unitPrice") or 0), int(o.get("qty") or 0), ""])
                seq += 1
        rid = ""
        receipt = e.get("receipt")
        if isinstance(receipt, dict) and receipt.get("id"):
            rid = str(receipt["id"])
            if rid not in self.files:
                self.files[rid] = {"dataUrl": jpeg_data_url(), "trashed": False}
        self.expense_rows[eid] = {
            "id": eid, "date": e.get("date"), "vendor": e.get("vendor", ""), "memo": e.get("memo", ""),
            "total": int(e.get("total", e.get("totalOnly", 0))), "receipt_id": rid,
            "source": e.get("source", "manual"), "needsDetails": bool(e.get("needsDetails")),
            "deliveryFee": int(e.get("deliveryFee") or 0),
            "discount": 0 if item_model else int(e.get("discount") or 0),
            "discountApplied": False if item_model else bool(e.get("discountApplied")),
            "category": e.get("category", ""),
        }

    def state_expenses(self):
        out = []
        for eid, row in self.expense_rows.items():
            own = [it for it in self.items if it[0] == eid]
            menus = []
            for it in sorted([x for x in own if x[2] == "menu"], key=lambda x: x[1]):
                menu = {
                    "id": "M%d" % it[1], "name": it[4], "qty": it[6], "unitPrice": it[5],
                    "options": [
                        {"id": "O%d" % o[1], "name": o[4], "qty": o[6], "unitPrice": o[5]}
                        for o in sorted([x for x in own if x[2] == "option" and x[3] == it[1]], key=lambda x: x[1])
                    ],
                }
                if it[7] != "" and it[7] is not None:
                    menu["discount"] = int(it[7])
                menus.append(menu)
            receipt = None
            if row["receipt_id"] and row["receipt_id"] in self.files and not self.files[row["receipt_id"]]["trashed"]:
                receipt = {"id": row["receipt_id"], "width": None, "height": None, "bytes": None, "capturedAt": None}
            out.append({
                "id": eid, "date": row["date"], "vendor": row["vendor"], "memo": row["memo"], "menus": menus,
                "deliveryFee": row["deliveryFee"], "discount": row["discount"], "discountApplied": row["discountApplied"],
                "category": row["category"] or None, "totalOnly": 0 if menus else row["total"], "receipt": receipt,
                "total": row["total"], "source": row["source"], "needsDetails": row["needsDetails"],
            })
        return out

    def record(self, action, payload, raw):
        self.calls.append((time.time(), action, copy.deepcopy(payload), copy.deepcopy(raw)))
        self.calls_by_action[action] = self.calls_by_action.get(action, 0) + 1

    def calls_of(self, action):
        with self.lock:
            return [c for c in self.calls if c[1] == action]

    def should_fail(self, action, payload):
        if self.offline_all:
            return True
        pred = self.fail_predicates.get(action)
        if pred and pred(payload):
            return True
        if self.fail_counts.get(action, 0) > 0:
            self.fail_counts[action] -= 1
            return True
        return False

    def guard(self, key, payload):
        op_id = str(payload.get("opId") or "")
        rev = payload.get("rev")
        rev = int(rev) if rev is not None and rev != "" else None
        cur = self.op_state.get(key)
        if op_id:
            if cur and cur.get("opId") == op_id:
                return {"key": key, "opId": op_id, "rev": rev, "cur": cur, "dup": True}
            if cur and cur.get("rev") is not None and (rev is None or rev <= int(cur["rev"])):
                raise Stale()
        return {"key": key, "opId": op_id, "rev": rev, "cur": cur, "dup": False}

    def commit(self, g, extra=None):
        if not g["opId"] and g["rev"] is None:
            # legacy write still bumps a synthetic revision
            base = int((g["cur"] or {}).get("rev") or 0)
            self.op_state[g["key"]] = {"opId": "", "rev": base + 1}
            return
        base = int((g["cur"] or {}).get("rev") or 0)
        st = {"opId": g["opId"], "rev": g["rev"] if g["rev"] is not None else base + 1}
        if extra:
            st.update(extra)
        self.op_state[g["key"]] = st

    def handle(self, req):
        action = req.get("action")
        payload = req.get("payload") or {}
        with self.lock:
            self.record(action, payload, req)
            if self.reject_empty_token and not req.get("token") and not req.get("idToken"):
                return {"ok": False, "error": "FORBIDDEN_TOKEN", "message": "토큰이 없습니다"}
        delay = self.delays.get(action, 0)
        if delay:
            time.sleep(delay)
        with self.lock:
            if self.should_fail(action, payload):
                return {"ok": False, "error": "NETWORK", "message": "네트워크 오류"}
        lost = False
        if self.response_lost_pred and action != "state":
            try:
                lost = bool(self.response_lost_pred(action, payload))
            except Exception:
                lost = False
        try:
            with self.lock:
                data = self.apply(action, payload)
        except Stale:
            return {"ok": False, "error": "STALE_REVISION", "message": "더 최신 저장이 있습니다"}
        except ValueError as e:
            code = str(e)
            msg = "mock failure"
            if code == "RECEIPT_BASE_MISMATCH":
                msg = "영수증 기준 파일이 서버와 다릅니다"
            return {"ok": False, "error": code, "message": msg}
        if lost:
            return {"ok": False, "error": "NETWORK_LOST", "message": "응답을 받지 못했습니다"}
        return {"ok": True, "data": data}

    def alive_file(self, fid):
        return bool(fid) and fid in self.files and not self.files[fid]["trashed"]

    def cleanup_list(self, st):
        out = []
        if not st:
            return out
        if "pendingCleanup" in st:
            for fid in (st.get("pendingCleanup") or []):
                fid = str(fid or "")
                if fid and fid not in out:
                    out.append(fid)
            return out
        rep = str(st.get("replacedFileId") or "")
        if st.get("cleanupFailed") and rep and rep != str(st.get("fileId") or ""):
            out.append(rep)
        return out

    def apply(self, action, payload):
        if action == "state":
            settings = copy.deepcopy(self.settings)
            settings["opState"] = copy.deepcopy(self.op_state)
            return {
                "meta": dict(self.meta, buildVersion="v0.4.11"), "settings": settings,
                "members": self.members, "events": self.events, "payments": list(self.payments.values()),
                "expenses": self.state_expenses(), "notices": [], "rejections": [], "handovers": [],
                "bankAlerts": [], "viewer": {"memberId": "M01", "isTreasurer": True, "status": "active"},
            }
        if action == "me":
            return {"name": "테스터", "email": "tester@example.com"}
        if action == "payments.save":
            p = copy.deepcopy(payload)
            pid = str(p.get("id") or ("P%03d" % (len(self.payments) + 1)))
            p["id"] = pid
            g = self.guard("payments:" + pid, p)
            if g["dup"]:
                return {"id": pid, "duplicate": True}
            p.pop("opId", None)
            p.pop("rev", None)
            self.payments[pid] = p
            self.commit(g, {"result": {"id": pid}})
            return {"id": pid}
        if action == "payments.delete":
            pid = str(payload.get("id") or "")
            g = self.guard("payments:" + pid, payload)
            if g["dup"]:
                return {"deleted": True, "duplicate": True}
            if pid not in self.payments:
                # v0.4.11 보완 서버 계약: 행이 없어도 삭제 리비전을 남겨 지연된 save가 되살리지 못하게 한다.
                self.commit(g, {"deleted": True, "result": {"missing": True}})
                raise ValueError("NOT_FOUND")
            self.payments.pop(pid, None)
            self.commit(g, {"deleted": True})
            return {"deleted": True}
        if action == "expenses.save":
            e = copy.deepcopy(payload)
            eid = str(e.get("id") or ("E%03d" % (len(self.expense_rows) + 1)))
            e["id"] = eid
            g = self.guard("expenses:" + eid, e)
            if g["dup"]:
                cur = self.expense_rows.get(eid, {})
                return {"id": eid, "total": cur.get("total"), "duplicate": True}
            menus = e.get("menus") or []
            item_model = any(isinstance(m, dict) and "discount" in m and m.get("discount") is not None for m in menus)
            total = 0
            for m in menus:
                sub = int(m.get("unitPrice") or 0) * int(m.get("qty") or 0) + sum(int(o.get("unitPrice") or 0) * int(o.get("qty") or 0) for o in (m.get("options") or []))
                total += sub - (int(m.get("discount") or 0) if item_model else 0)
            total = (total + int(e.get("deliveryFee") or 0) - (0 if item_model else int(e.get("discount") or 0))) if menus else int(e.get("totalOnly") or e.get("total") or 0)
            e["total"] = total
            prev = self.expense_rows.get(eid, {})
            receipt_id = prev.get("receipt_id", "")
            saved = dict(e)
            saved["receipt"] = None
            self._store_expense(saved)
            self.expense_rows[eid]["receipt_id"] = receipt_id
            self.commit(g, {"result": {"id": eid, "total": total}})
            return {"id": eid, "total": total}
        if action == "expenses.delete":
            eid = str(payload.get("id") or "")
            g = self.guard("expenses:" + eid, payload)
            if g["dup"]:
                return {"deleted": True, "duplicate": True}
            if eid not in self.expense_rows:
                self.commit(g, {"deleted": True, "result": {"missing": True}})
                raise ValueError("NOT_FOUND")
            self.expense_rows.pop(eid, None)
            self.items = [it for it in self.items if it[0] != eid]
            self.commit(g, {"deleted": True})
            return {"deleted": True}
        if action == "receipts.upload":
            eid = str(payload.get("expenseId") or "")
            if eid not in self.expense_rows:
                raise ValueError("NOT_FOUND")
            op_id = str(payload.get("opId") or "")
            has_base = "baseFileId" in payload
            base = str(payload.get("baseFileId") or "")
            row = self.expense_rows[eid]
            cur_id = str(row.get("receipt_id") or "")
            # 구버전(v0.4.10) Apps Script 흉내: 기존 파일이 살아 있으면 교체 요청에도 옛 파일을 reused로 돌려준다.
            if self.legacy_receipt_ack:
                if self.alive_file(cur_id):
                    return {"fileId": cur_id, "reused": True}
                self.upload_created += 1
                fid = "FILE%d" % (100 + self.upload_created)
                self.files[fid] = {"dataUrl": payload.get("dataUrl") or "", "trashed": False}
                row["receipt_id"] = fid
                self.uploads_by_expense.setdefault(eid, []).append(fid)
                return {"fileId": fid}
            st = self.receipt_ops.get(eid)
            # v0.4.11 2차 보완 mock 계약: 증명된 전임 작업 커밋 조회(reconcile)
            if payload.get("reconcile"):
                if not op_id or not st or st.get("opId") != op_id or not st.get("fileId"):
                    raise ValueError("RECEIPT_PREDECESSOR_NOT_FOUND")
                if str(st.get("fileId")) != cur_id or not self.alive_file(st.get("fileId")):
                    raise ValueError("RECEIPT_PREDECESSOR_NOT_FOUND")
                pend = self.cleanup_list(st)
                return {"fileId": st["fileId"], "opId": op_id, "reused": True,
                        "replacedFileId": st.get("replacedFileId") if str(st.get("replacedFileId") or "") != str(st.get("fileId")) else "",
                        "cleanupFailed": len(pend) > 0, "pendingCleanup": pend}
            if op_id and st and st.get("opId") == op_id and self.alive_file(st.get("fileId")):
                if cur_id != st["fileId"]:
                    row["receipt_id"] = st["fileId"]
                    cur_id = st["fileId"]
                old_replaced = str(st.get("replacedFileId") or "")
                trash_old = False
                remaining = []
                for fid in self.cleanup_list(st):
                    if not fid or fid == st["fileId"]:
                        continue
                    if self.fail_trash:
                        remaining.append(fid)
                    elif self.alive_file(fid):
                        self.files[fid]["trashed"] = True
                        trash_old = True
                cleanup_failed = len(remaining) > 0
                st["pendingCleanup"] = remaining
                st["cleanupFailed"] = cleanup_failed
                return {"fileId": st["fileId"], "opId": op_id, "reused": True,
                        "replacedFileId": old_replaced, "trashOld": trash_old,
                        "cleanupFailed": cleanup_failed, "pendingCleanup": remaining}
            cur_alive = self.alive_file(cur_id)
            if op_id:
                if cur_alive and has_base and base != cur_id:
                    raise ValueError("RECEIPT_BASE_MISMATCH")
            elif cur_alive:
                return {"fileId": cur_id, "reused": True}
            old_id = cur_id if cur_alive else ""
            prior = [p for p in self.cleanup_list(st) if p != cur_id]
            self.upload_created += 1
            fid = "FILE%d" % (100 + self.upload_created)
            self.files[fid] = {"dataUrl": payload.get("dataUrl") or "", "trashed": False}
            row["receipt_id"] = fid
            self.uploads_by_expense.setdefault(eid, []).append(fid)
            pending = [p for p in prior if p != fid]
            self.receipt_ops[eid] = {"opId": op_id, "fileId": fid,
                                     "replacedFileId": old_id if old_id and old_id != fid else "",
                                     "cleanupFailed": len(pending) > 0, "pendingCleanup": pending}
            trash_old = False
            if old_id and old_id != fid:
                if self.fail_trash:
                    if old_id not in pending:
                        pending.append(old_id)
                elif self.alive_file(old_id):
                    self.files[old_id]["trashed"] = True
                    trash_old = True
            self.receipt_ops[eid]["pendingCleanup"] = pending
            self.receipt_ops[eid]["cleanupFailed"] = len(pending) > 0
            return {"fileId": fid, "opId": op_id, "reused": False,
                    "replacedFileId": old_id if old_id and old_id != fid else "",
                    "trashOld": trash_old, "cleanupFailed": len(pending) > 0, "pendingCleanup": pending}
        if action == "receipts.cleanup":
            eid = str(payload.get("expenseId") or "")
            st = self.receipt_ops.get(eid)
            if not st:
                return {"cleaned": [], "remaining": [], "cleanupFailed": False}
            active_refs = {str(r.get("receipt_id") or "") for r in self.expense_rows.values()}
            active = str(st.get("fileId") or "")
            cleaned = []
            remaining = []
            for fid in self.cleanup_list(st):
                if not fid or fid == active or fid in active_refs:
                    continue
                if self.fail_trash:
                    remaining.append(fid)
                else:
                    if self.alive_file(fid):
                        self.files[fid]["trashed"] = True
                    cleaned.append(fid)
            st["pendingCleanup"] = remaining
            st["cleanupFailed"] = len(remaining) > 0
            if str(st.get("replacedFileId") or "") not in remaining:
                st["replacedFileId"] = ""
            return {"cleaned": cleaned, "remaining": remaining, "cleanupFailed": len(remaining) > 0}
        if action == "receipts.get":
            eid = str(payload.get("expenseId") or "")
            row = self.expense_rows.get(eid)
            if not row or not self.alive_file(row.get("receipt_id")):
                raise ValueError("NOT_FOUND")
            fid = row["receipt_id"]
            return {"mime": "image/jpeg", "dataUrl": self.files[fid]["dataUrl"]}
        if action in ("members.save", "members.v2.save"):
            p = copy.deepcopy(payload)
            op_id = str(p.get("opId") or "")
            if not p.get("id") and op_id:
                reg = self.op_state.get("create:members:" + op_id)
                if reg and (reg.get("result") or {}).get("id"):
                    return {"id": reg["result"]["id"], "role": reg["result"].get("role"), "duplicate": True}
            if p.get("id"):
                cur = next((m for m in self.members if m["id"] == p["id"]), None)
                if cur:
                    for k in ("name", "joined", "role", "note", "exemptRegular", "exemptFrom", "exemptTo", "exemptPeriods"):
                        if k in p:
                            cur[k] = p[k]
                    if isinstance(p.get("changeLogs"), list):
                        logs = cur.setdefault("changeLogs", [])
                        seen = {(x.get("at"), x.get("type"), x.get("text")) for x in logs}
                        for x in p["changeLogs"]:
                            key = (x.get("at"), x.get("type"), x.get("text"))
                            if key not in seen:
                                seen.add(key)
                                logs.append(x)
                    return {"id": cur["id"], "role": cur.get("role")}
            new_id = "M%02dS" % (len(self.members) + 1)
            self.members.append({"id": new_id, "name": p.get("name"), "email": "", "role": p.get("role") or "멤버",
                                 "status": "active", "joined": p.get("joined"), "left": None,
                                 "exemptRegular": bool(p.get("exemptRegular")), "exemptFrom": p.get("exemptFrom"),
                                 "exemptTo": p.get("exemptTo"), "exemptPeriods": p.get("exemptPeriods") or [],
                                 "treasurer": False})
            if op_id:
                self.op_state["create:members:" + op_id] = {"opId": op_id, "rev": 1, "deleted": False,
                                                             "result": {"id": new_id, "role": p.get("role") or "멤버"}}
            return {"id": new_id}
        if action == "members.approve":
            m = next((x for x in self.members if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "active"; m["left"] = None
            return {"id": payload.get("id")}
        if action == "members.leave":
            m = next((x for x in self.members if x["id"] == payload.get("id")), None)
            if m:
                m["status"] = "left"; m["left"] = "2026-12-22"
            return {"id": payload.get("id")}
        if action == "dues.save":
            self.settings["duesHistory"] = copy.deepcopy(payload.get("duesHistory"))
            self.settings["duesChangeLog"] = copy.deepcopy(payload.get("duesChangeLog") or [])
            return {"duesHistory": payload.get("duesHistory"), "duesChangeLog": payload.get("duesChangeLog")}
        if action in ("events.save", "events.delete", "bankAlerts.save", "bankAlerts.delete"):
            return {"ok": True}
        return {}

    def other_device_expense(self, eid, memo, rev, op_id="other-device-op"):
        with self.lock:
            self.expense_rows[eid]["memo"] = memo
            for it in self.items:
                pass
            cur = self.op_state.get("expenses:" + eid, {})
            self.op_state["expenses:" + eid] = {"opId": op_id, "rev": rev,
                                               "result": {"id": eid, "total": self.expense_rows[eid]["total"]}}
            return cur


class MockHandler(http.server.BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length)
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            req = {}
        resp = self.server.mock.handle(req)
        body = json.dumps(resp, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self._cors()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a, **k):
        pass


def fixture():
    return {
        "meta": {"band": "테스트밴드", "year": 2026, "schemaVersion": 2, "version": "1",
                 "storage": {"sheetId": "S1", "receiptFolderId": "F1", "ownerEmail": "tester@example.com"},
                 "dataMode": "connected", "buildVersion": "v0.4.11"},
        "settings": {
            "regularDues": 20000,
            "duesHistory": [{"from": "2026-10", "amount": 25000, "at": "", "note": ""},
                            {"from": "2027-01", "amount": 40000, "at": "", "note": ""}],
            "duesChangeLog": [],
        },
        "members": [
            {"id": "M01", "name": "테스터", "email": "", "role": "총무", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": True},
            {"id": "M02", "name": "김테스트", "email": "", "role": "일렉, 단장", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M03", "name": "박테스트", "email": "", "role": "건반", "status": "active", "joined": "2026-10-01",
             "left": None, "exemptRegular": False, "exemptFrom": "2027-01", "exemptTo": "2027-03", "treasurer": False,
             "changeLogs": [{"at": "2026-12-01T00:00:00.000Z", "type": "exemption", "text": "정기회비 면제 변경: 없음 → 2027-01~2027-03 면제"},
                            {"at": "2026-12-02T00:00:00.000Z", "type": "role", "text": "직책·파트 변경: 일렉 → 드럼"}]},
            {"id": "M05", "name": "오래전탈퇴", "email": "", "role": "드럼", "status": "left", "joined": "2026-10-01",
             "left": "2026-10-15", "exemptRegular": False, "exemptFrom": None, "exemptTo": None, "treasurer": False},
            {"id": "M00", "name": "기타수입", "email": "", "role": "시스템", "status": "system", "joined": "2026-10-01",
             "left": None, "exemptRegular": True, "treasurer": False},
        ],
        "events": [
            {"id": "EV1", "name": "송년회", "date": "2026-12-15", "amount": 15000, "attendees": ["M01", "M02"], "memo": ""},
        ],
        "payments": [
            {"id": "P001", "memberId": "M02", "kind": "regular", "eventId": "", "paidAt": "2026-11-02", "amount": 40000,
             "allocations": [{"period": "2026-10", "amount": 20000}, {"period": "2026-11", "amount": 20000}], "memo": "기존 정기"},
            {"id": "P002", "memberId": "M02", "kind": "other", "eventId": "", "paidAt": "2026-12-02", "amount": 3000,
             "allocations": [], "memo": "기존 비정기"},
            {"id": "P003", "memberId": "M01", "kind": "special", "eventId": "EV1", "paidAt": "2026-12-15", "amount": 15000,
             "allocations": [], "memo": "송년회 회비"},
            {"id": "P004", "memberId": "M00", "kind": "other", "eventId": "", "paidAt": "2026-12-05", "amount": 23,
             "allocations": [], "memo": "이자"},
            {"id": "P005", "memberId": "M03", "kind": "regular", "eventId": "", "paidAt": "2026-11-10", "amount": 20000,
             "allocations": [{"period": "2026-11", "amount": 20000}], "memo": "11월 정기"},
            {"id": "P006", "memberId": "M02", "kind": "regular", "eventId": "", "paidAt": "2025-12-30", "amount": 20000,
             "allocations": [{"period": "2025-12", "amount": 20000}], "memo": "전년도 정기"},
        ],
        "receipt_files": {"FILE1": jpeg_data_url((20, 80, 200)), "OTHERFILE": jpeg_data_url((200, 20, 20))},
        "expenses": [
            {"id": "E001", "date": "2026-12-10", "vendor": "테스트마트", "memo": "회의용 간식",
             "menus": [
                 {"id": "M1", "name": "생수", "qty": 2, "unitPrice": 1000, "options": [], "discount": 0},
                 {"id": "M2", "name": "김밥", "qty": 2, "unitPrice": 3000, "options": [{"id": "O1", "name": "소스", "qty": 1, "unitPrice": 500}], "discount": 500},
             ],
             "deliveryFee": 1000, "discount": 0, "discountApplied": False, "total": 9000,
             "receipt": None, "source": "manual", "needsDetails": False, "category": "regular"},
            {"id": "E002", "date": "2026-12-11", "vendor": "영수증가게", "memo": "",
             "menus": [{"id": "M1", "name": "김밥", "qty": 1, "unitPrice": 5000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 5000,
             "receipt": {"id": "FILE1", "width": 800, "height": 600, "bytes": 12345, "capturedAt": "2026-12-11T10:00:00Z"},
             "source": "manual", "needsDetails": False, "category": "irregular"},
            {"id": "E003", "date": "2026-12-12", "vendor": "지출가게", "memo": "",
             "menus": [{"id": "M1", "name": "종이컵", "qty": 1, "unitPrice": 3000, "options": [], "discount": 0}],
             "deliveryFee": 0, "discount": 0, "discountApplied": False, "total": 3000,
             "receipt": None, "source": "manual", "needsDetails": False, "category": "general"},
        ],
    }


class Checker:
    def __init__(self):
        self.results = []

    def ok(self, name, cond, detail=""):
        self.results.append((name, bool(cond), str(detail)))
        print(("PASS " if cond else "FAIL ") + name + ((" — " + str(detail)[:400]) if detail else ""))

    def failed(self):
        return [r for r in self.results if not r[1]]


def wait_until(fn, timeout=8.0, interval=0.12):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            v = fn()
            if v:
                return v
            last = v
        except Exception as e:
            last = e
        time.sleep(interval)
    return last


def wait_inflight_done(page, timeout=8.0):
    try:
        return wait_until(lambda: page.evaluate("!!window.__bp && window.__bp.bgState.inflight === 0"), timeout, 0.1)
    except Exception:
        return False


def wait_synced(page, timeout=8.0):
    def settled():
        return page.evaluate("!!window.__bp && window.__bp.bgState.inflight === 0 && window.__bp.readOutbox().length === 0 && document.getElementById('sync-status').hidden")
    return wait_until(settled, timeout, 0.12)


def wait_boot(page, timeout=10.0):
    page.wait_for_function("window.__bp && !document.getElementById('app').hidden", timeout=int(timeout * 1000))


def set_expense_month_open(page, exp_id):
    """지출 탭·2026-12·해당 지출 카드 펼침까지 맞춘다."""
    open_tab(page, "expense")
    page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();")
    page.wait_for_timeout(120)
    page.evaluate("(id) => window.__bp.setExpenseCardOpen(id, true)", exp_id)
    page.wait_for_timeout(80)


def save_expense_receipt(page, exp_id, file_path):
    """지출 수정 모달에서 영수증 사진을 첨부해 저장한다."""
    page.click('[data-action="edit-expense"][data-id="%s"]' % exp_id)
    page.wait_for_timeout(160)
    page.locator("input[data-receipt-input]").first.set_input_files(str(file_path))
    wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
    page.wait_for_timeout(80)
    page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
    wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)


def load_app(page, base, mock_port, token="test-token", fresh=True):
    page.goto(base + "/index.html")
    page.wait_for_timeout(150)
    if fresh:
        page.evaluate(
            """(args) => {
                localStorage.clear();
                localStorage.setItem('bluepocket.connection.v1', JSON.stringify({
                    appsScriptUrl: args.url, treasurerToken: args.token, mode: 'connected'
                }));
                localStorage.setItem('bluepocket.settings', JSON.stringify({
                    theme: 'dark', scale: '1.0', treasurerOnly: true, showHiddenMenus: false
                }));
            }""",
            {"url": "http://127.0.0.1:%d/exec" % mock_port, "token": token},
        )
    page.reload()
    wait_boot(page)
    wait_synced(page, 8)


def open_tab(page, tab):
    page.click('.tab[data-tab="%s"]' % tab)
    page.wait_for_timeout(180)


def period_of(page):
    return page.evaluate("({tab: window.__bp.ui.tab, home: window.__bp.ui.homePeriod, dues: window.__bp.ui.duesPeriod, expense: window.__bp.ui.expensePeriod})")


def swipe(page, selector, dx, dy=0, steps=4):
    box = page.locator(selector).bounding_box()
    cx = box["x"] + box["width"] / 2
    cy = box["y"] + box["height"] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    for i in range(1, steps + 1):
        page.mouse.move(cx + dx * i / steps, cy + dy * i / steps)
    page.mouse.up()
    page.wait_for_timeout(180)


def outbox_entries(page):
    return page.evaluate("window.__bp.readOutbox()")


def main():
    fx = fixture()
    mock = MockApi(fx)
    mock_port = free_port()
    mock_server = http.server.ThreadingHTTPServer(("127.0.0.1", mock_port), MockHandler)
    mock_server.mock = mock
    threading.Thread(target=mock_server.serve_forever, daemon=True).start()

    app_port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    app_server = http.server.ThreadingHTTPServer(("127.0.0.1", app_port), handler)
    app_server.log_message = lambda *a, **k: None
    threading.Thread(target=app_server.serve_forever, daemon=True).start()

    chk = Checker()
    errors = []
    tmpdir = pathlib.Path(tempfile.mkdtemp(prefix="bp_v0411_"))
    r1 = tmpdir / "r1.jpg"; make_receipt_file(r1, (20, 200, 60))
    r2 = tmpdir / "r2.jpg"; make_receipt_file(r2, (200, 200, 20))
    r3 = tmpdir / "r3.jpg"; make_receipt_file(r3, (120, 20, 200))
    r4 = tmpdir / "r4.jpg"; make_receipt_file(r4, (20, 200, 200))
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            context = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            base = "http://127.0.0.1:%d" % app_port
            load_app(page, base, mock_port)

            # =========================================================
            # Item 1. 회원명단 '이번 달 회비' 요약 카드 → 정기회비 모달
            # =========================================================
            open_tab(page, "members")
            item1 = page.evaluate(
                """() => {
                    const headBtn = document.querySelector('.members-head [data-action]');
                    const card = document.querySelector('.stat[data-action="open-dues-info"]');
                    const view = document.getElementById('view').getBoundingClientRect();
                    const cr = card ? card.getBoundingClientRect() : null;
                    return { headBtn: !!headBtn, headText: document.querySelector('.members-head')?.innerText || '',
                             hasCard: !!card, text: card ? card.innerText.replace(/\\n/g, ' ') : '',
                             inGrid: !!(card && card.closest('.stat-grid')),
                             right: cr ? view.right - cr.right : null, due: window.__bp.store.duesForPeriod('2026-12') };
                }"""
            )
            chk.ok("1 회원명단 우상단 '이번달회비' 버튼 제거", not item1["headBtn"] and "이번달회비" not in page.inner_text("#view"), item1["headText"])
            chk.ok("1 '이번 달 회비' 요약 카드가 클릭 가능·동적 금액 반영(25,000원)", item1["hasCard"] and item1["inGrid"] and "이번 달 회비" in item1["text"] and "25,000원" in item1["text"] and item1["due"] == 25000, item1)
            page.click('.stat[data-action="open-dues-info"]')
            page.wait_for_timeout(160)
            chk.ok("1 요약 카드 탭 → 기존 정기회비 모달(적용월·금액 변경·변경 로그)", (not page.evaluate("document.getElementById('sheet').hidden")) and page.inner_text("#sheet-title") == "이번달회비" and "적용 시작월" in page.inner_text("#sheet-body") and "2026년 10월부터" in page.inner_text("#sheet-body") and "25,000원" in page.inner_text("#sheet-body") and page.locator('[data-action="edit-dues"]').count() > 0, page.inner_text("#sheet-body")[:180].replace("\n", " | "))
            page.click("#sheet-close"); page.wait_for_timeout(80)

            # =========================================================
            # Item 2. 재실행=홈·현재 월 / 다른 월 탭 진입 시 현재 월 리셋 / 연도 경계
            # =========================================================
            open_tab(page, "dues")
            page.click('[data-action="month"][data-scope="dues"][data-dir="-1"]')
            page.wait_for_timeout(120)
            chk.ok("2 활성 탭(회비) 안에서 월 이동은 유지(2026-11)", period_of(page)["dues"] == "2026-11" and "2026년 11월" in page.inner_text(".month-nav-label"))
            open_tab(page, "expense")
            chk.ok("2 다른 월 탭(지출) 진입 시 현재 달력 월(2026-12)로 리셋", period_of(page)["expense"] == "2026-12" and period_of(page)["dues"] == "2026-11")
            page.click('[data-action="month"][data-scope="expense"][data-dir="-1"]'); page.wait_for_timeout(120)
            chk.ok("2 지출 탭 안에서 과거 월 이동 유지(2026-11)", period_of(page)["expense"] == "2026-11")
            open_tab(page, "members")
            open_tab(page, "expense")
            chk.ok("2 과거 월을 보던 탭을 다시 진입하면 현재 월(2026-12)로 리셋", period_of(page)["expense"] == "2026-12" and "2026년 12월" in page.inner_text(".month-nav-label"), period_of(page))
            page.click('[data-action="month"][data-scope="expense"][data-dir="-1"]'); page.wait_for_timeout(120)
            # 활성 탭에 머문 채 탭을 다시 눌러도(같은 탭) 월 유지
            page.click('.tab[data-tab="expense"]'); page.wait_for_timeout(120)
            chk.ok("2 활성 탭 자체를 다시 눌러도 의도적 월 이동 유지", period_of(page)["expense"] == "2026-11")
            # 콜드 스타트: 지출 탭·과거 월 상태에서 재실행 → 홈·현재 월
            page.evaluate("window.__bp.ui.tab = 'expense'; window.__bp.ui.expensePeriod = '2026-11'; window.__bp.ui.duesPeriod = '2026-10'; window.__bp.render();")
            page.reload(); wait_boot(page); wait_synced(page, 6)
            p2 = period_of(page)
            chk.ok("2 앱 재실행(콜드 스타트) → 홈 탭·현재 달력 월(2026-12)로 열기", p2["tab"] == "home" and p2["expense"] == "2026-12" and p2["dues"] == "2026-12" and p2["home"] == "2026-12" and page.evaluate("document.querySelector('.tab[data-tab=\"home\"]').classList.contains('active')"), p2)
            yb = page.evaluate("""() => ({
                dec26: window.__bp.periodForToday('2026-12-22', 2026),
                jan27: window.__bp.periodForToday('2027-01-05', 2026),
                dec25: window.__bp.periodForToday('2025-12-31', 2026),
                jan27self: window.__bp.periodForToday('2027-01-05', 2027)
            })""")
            chk.ok("2 연도 경계: 장부 연도 밖 달력 월은 유효 월(1~12월)로 고정", yb == {"dec26": "2026-12", "jan27": "2026-12", "dec25": "2026-01", "jan27self": "2027-01"}, yb)

            # =========================================================
            # Item 3. 월 이동 좌우 스와이프
            # =========================================================
            open_tab(page, "dues")
            # 2026-12(12월 경계): 왼쪽(다음 달)으로 밀어도 이동 없음
            swipe(page, '[data-month-nav="dues"]', -90)
            chk.ok("3 12월에서 다음 달 스와이프 → 유효 기간 경계로 이동 없음", period_of(page)["dues"] == "2026-12")
            # 오른쪽(이전 달)으로 밀기 → 2026-11
            swipe(page, '[data-month-nav="dues"]', 90)
            chk.ok("3 오른쪽 스와이프 → 이전 달(2026-11)", period_of(page)["dues"] == "2026-11" and "2026년 11월" in page.inner_text(".month-nav-label"))
            # 세로 스크롤 의도(세로 이동 큼) → 이동 없음
            swipe(page, '[data-month-nav="dues"]', 70, dy=120)
            chk.ok("3 세로 스크롤 제스처는 월 이동으로 오인하지 않음", period_of(page)["dues"] == "2026-11")
            # 짧은 가로 이동 → 이동 없음(오작동 방지)
            swipe(page, '[data-month-nav="dues"]', -20)
            chk.ok("3 짧은 가로 이동은 무시(오작동 방지)", period_of(page)["dues"] == "2026-11")
            # 화살표 버튼 유지
            page.click('[data-action="month"][data-scope="dues"][data-dir="-1"]'); page.wait_for_timeout(120)
            chk.ok("3 화살표 버튼 유지(2026-10)", period_of(page)["dues"] == "2026-10")
            # 1월 경계: 이전 달 스와이프 불가
            page.evaluate("window.__bp.ui.duesPeriod = '2026-01'; window.__bp.render();")
            page.wait_for_timeout(120)
            swipe(page, '[data-month-nav="dues"]', 90)
            chk.ok("3 1월에서 이전 달 스와이프 → 1월 경계 유지", period_of(page)["dues"] == "2026-01" and page.evaluate("document.querySelector('[data-action=\"month\"][data-scope=\"dues\"][data-dir=\"-1\"]').disabled"))
            # 유효 범위 12월로 복귀
            page.evaluate("window.__bp.ui.duesPeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(100)

            # =========================================================
            # Item 4·5. 지출 카드 기본 접힘 아코디언·정렬
            # =========================================================
            open_tab(page, "expense")
            cards = page.evaluate(
                """() => [...document.querySelectorAll('.exp-card')].map(c => ({
                    id: c.dataset.expId,
                    collapsed: c.classList.contains('is-collapsed'),
                    bodyHidden: c.querySelector('.exp-body').hidden,
                    toggleVisible: !!c.querySelector('.exp-toggle') && c.querySelector('.exp-toggle').checkVisibility(),
                    expanded: c.querySelector('.exp-toggle')?.getAttribute('aria-expanded'),
                    headText: c.querySelector('.exp-head')?.innerText.replace(/\\n/g, ' '),
                    allText: c.innerText.replace(/\\n/g, ' '),
                    vendor: c.querySelector('.exp-vendor')?.innerText || '',
                    badge: c.querySelector('.badge-cat')?.innerText || '',
                    date: c.querySelector('.exp-meta')?.innerText || '',
                    total: c.querySelector('.exp-total')?.innerText || ''
                }))"""
            )
            chk.ok("5 지출 카드 기본 접힘(모든 카드 .exp-body 숨김·aria-expanded=false)", len(cards) == 3 and all(c["collapsed"] and c["bodyHidden"] and c["expanded"] == "false" for c in cards), cards)
            chk.ok("5 접힌 카드에는 사용처·구분 배지·날짜·총액만 보이고 품목·메모·영수증·수정/삭제는 숨김", all(("생수" not in c["allText"] and "회의용 간식" not in c["allText"] and "영수증 보기" not in c["allText"] and "수정" not in c["allText"]) for c in cards) and all(c["vendor"] and c["badge"] and c["date"] and c["total"] for c in cards), [c["allText"] for c in cards])
            # 카드별 독립 토글
            page.click('.exp-card[data-exp-id="E001"] .exp-toggle'); page.wait_for_timeout(120)
            st1 = page.evaluate("""() => ({open: ['E001','E002','E003'].map(id => { const c = document.querySelector('.exp-card[data-exp-id="'+id+'"]'); return [id, !c.querySelector('.exp-body').hidden, c.querySelector('.exp-toggle').getAttribute('aria-expanded')]; })})""")
            chk.ok("5 카드 탭 → E001만 펼쳐짐(카드별 독립)", st1["open"] == [["E001", True, "true"], ["E002", False, "false"], ["E003", False, "false"]], st1)
            e1_vis = page.evaluate("""() => { const c = document.querySelector('.exp-card[data-exp-id="E001"]'); return { text: c.innerText.replace(/\\n/g, ' '), hasReceiptBtn: !!c.querySelector('[data-action="view-receipt"]'), hasNoReceiptText: c.innerText.includes('영수증 없음'), hasItems: [...c.querySelectorAll('.items .item-name')].map(x => x.innerText), hasActions: !!c.querySelector('.exp-actions') && c.querySelector('.exp-actions').checkVisibility() }; }""")
            chk.ok("5 펼치면 품목·옵션·할인 표시, 영수증 없음이면 영수증 버튼 없음·'영수증 없음' 문구 없음", "생수" in e1_vis["hasItems"] and "소스" in e1_vis["hasItems"] and "품목 할인" in e1_vis["text"] and not e1_vis["hasReceiptBtn"] and not e1_vis["hasNoReceiptText"] and e1_vis["hasActions"], e1_vis)
            # 내부 버튼(수정) 클릭 시 카드 토글 방지
            page.click('.exp-card[data-exp-id="E001"] [data-action="edit-expense"]')
            page.wait_for_timeout(160)
            chk.ok("5 내부 수정 버튼 클릭 → 지출 수정 모달, 카드는 펼침 유지(토글 방지)", page.inner_text("#sheet-title") == "지출 기록 수정" and page.evaluate("!document.querySelector('.exp-card[data-exp-id=\"E001\"] .exp-body').hidden"))
            page.click("#sheet-close"); page.wait_for_timeout(100)
            # E002 펼쳐서 영수증 버튼 클릭 → 영수증 모달, 카드 유지
            page.click('.exp-card[data-exp-id="E002"] .exp-toggle'); page.wait_for_timeout(120)
            page.click('[data-action="view-receipt"][data-id="E002"]')
            loaded = wait_until(lambda: page.evaluate("(() => { const i = document.getElementById('zoom-img'); return !!(i && i.src && i.src.startsWith('blob:')); })()"), 4)
            chk.ok("5 E002 영수증 보기 클릭 → 영수증 모달·카드 펼침 유지", loaded and page.evaluate("!document.querySelector('.exp-card[data-exp-id=\"E002\"] .exp-body').hidden"))
            page.click("#sheet-close"); page.wait_for_timeout(100)
            # Item 4: 수정·삭제 아이콘 오른쪽 끝 정렬(영수증 유무 무관)
            align = page.evaluate(
                """() => ['E001','E002'].map(id => {
                    const c = document.querySelector('.exp-card[data-exp-id="'+id+'"]');
                    const card = c.getBoundingClientRect();
                    const act = c.querySelector('.exp-actions').getBoundingClientRect();
                    const cs = getComputedStyle(c);
                    const innerRight = card.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
                    const editBtn = c.querySelector('[data-action="edit-expense"]').getBoundingClientRect();
                    const delBtn = c.querySelector('[data-action="delete-expense"]').getBoundingClientRect();
                    return { id, gap: Math.abs(innerRight - act.right), editRight: editBtn.right, delRight: delBtn.right, actLeft: act.left, cardLeft: card.left };
                })"""
            )
            chk.ok("4 영수증 유무와 무관하게 수정·삭제 아이콘이 카드 오른쪽 끝에 정렬", all(a["gap"] <= 1.5 and a["delRight"] >= a["editRight"] - 0.5 for a in align) and abs(align[0]["gap"] - align[1]["gap"]) <= 0.5, align)
            # 접기: 카드 헤더 다시 탭
            page.click('.exp-card[data-exp-id="E001"] .exp-toggle'); page.wait_for_timeout(100)
            chk.ok("5 카드 헤더 다시 탭 → 접힘 복귀", page.evaluate("document.querySelector('.exp-card[data-exp-id=\"E001\"] .exp-body').hidden"))

            # =========================================================
            # Item 6. 회비 탭 연/월 전체 회비 수입 = 홈 총수입·월수입
            # =========================================================
            open_tab(page, "home")
            home_vals = page.evaluate("""() => { const rows = [...document.querySelectorAll('.annual-row')].map(r => r.innerText.replace(/\\n/g, ' ')); const stats = [...document.querySelectorAll('.stat')].map(s => s.innerText.replace(/\\n/g, ' ')); return { rows, stats, incomeTotal: window.__bp.store.compute().incomeTotal, decIncome: window.__bp.store.compute().months.find(m => m.period === '2026-12').income }; }""")
            chk.ok("6 홈 연간 총수입·이번 달 수입 기준값(78,023원 / 18,023원)", home_vals["incomeTotal"] == 78023 and home_vals["decIncome"] == 18023 and any("78,023원" in r for r in home_vals["rows"]) and any("이번 달 수입" in s and "18,023원" in s for s in home_vals["stats"]), home_vals)
            open_tab(page, "dues")
            dues_stats = page.evaluate("[...document.querySelectorAll('.stat-grid .stat')].map(s => s.innerText.replace(/\\n/g, ' '))")
            chk.ok("6 회비 탭 2026년 전체 회비 수입 78,023원·12월 18,023원(정기+비정기+특별+기타 M00)", any("2026년 전체 회비 수입" in s and "78,023원" in s for s in dues_stats) and any("12월 전체 회비 수입" in s and "18,023원" in s for s in dues_stats), dues_stats)
            page.click('[data-action="month"][data-scope="dues"][data-dir="-1"]'); page.wait_for_timeout(120)
            dues_nov = page.evaluate("[...document.querySelectorAll('.stat-grid .stat')].map(s => s.innerText.replace(/\\n/g, ' '))")
            chk.ok("6 11월: 연 전체 78,023원·월 60,000원 = 홈 월수입", any("78,023원" in s for s in dues_nov) and any("11월 전체 회비 수입" in s and "60,000원" in s for s in dues_nov) and page.evaluate("window.__bp.store.compute().months.find(m => m.period === '2026-11').income") == 60000, dues_nov)
            chk.ok("6 하단 당월 정기회비 요약은 별도 유지(전체 회비 수입과 분리)", page.evaluate("document.querySelector('.dues-amount')?.innerText.replace(/[^0-9]/g, '')") == str(page.evaluate("window.__bp.store.duesSummary('2026-11').amount")), page.inner_text(".dues-hero").replace("\n", " "))
            # 정기회비 요약 금액(allocated)과 전체 회비 수입이 다름을 확인
            chk.ok("6 월 전체 회비 수입(60,000)과 정기회비 배분 합계는 서로 다른 값(중복 합산 없음)", page.evaluate("window.__bp.store.duesSummary('2026-11').amount") != 60000)
            page.evaluate("window.__bp.ui.duesPeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(100)

            # =========================================================
            # Item 7. 회원 변경 로그 — 직책만 기록(파트·이름·가입일 미기록)
            # =========================================================
            open_tab(page, "members")
            # 기존 합성 로그(M03: 면제+옛 파트 로그)는 아직 마이그레이션 전이므로 로그 모달에는 그대로 보인다.
            m7 = page.evaluate(
                """() => {
                    const st = window.__bp.store;
                    const m = st.addMember({ name: '로그검사', joined: '2026-10-01', role: '일렉' });
                    const count = () => (st.memberById(m.id).changeLogs || []).length;
                    const r = { id: m.id };
                    st.updateMember(m.id, { role: '드럼' });
                    r.afterPart = count();
                    st.updateMember(m.id, { name: '로그검사2', joined: '2026-10-02' });
                    r.afterNameJoin = count();
                    st.updateMember(m.id, { role: '단장, 드럼' });
                    r.afterPos = count(); r.log1 = (st.memberById(m.id).changeLogs || []).slice(-1)[0];
                    st.updateMember(m.id, { role: '고문, 드럼' });
                    r.afterPos2 = count(); r.log2 = (st.memberById(m.id).changeLogs || []).slice(-1)[0];
                    st.updateMember(m.id, { role: '고문, 베이스' });
                    r.afterPart2 = count();
                    return r;
                }"""
            )
            chk.ok("7 파트만 변경·이름·가입일 변경은 로그 없음", m7["afterPart"] == 0 and m7["afterNameJoin"] == 0 and m7["afterPart2"] == 2, m7)
            chk.ok("7 직책 변경만 기록(없음→단장, 단장→고문)", m7["log1"]["type"] == "role" and m7["log1"]["text"] == "직책 변경: 없음 → 단장" and m7["log2"]["text"] == "직책 변경: 단장 → 고문" and "파트" not in m7["log1"]["text"] + m7["log2"]["text"], [m7["log1"], m7["log2"]])
            page.evaluate("window.__bp.render()"); page.wait_for_timeout(120)
            chk.ok("7 직책 로그가 생긴 회원만 명단에 로그 아이콘 표시", page.evaluate("(id) => !!document.querySelector('.member-row[data-id=\"' + id + '\"] .member-log-btn')", m7["id"]))

            # =========================================================
            # Item 8. Durable outbox — 전송 전 영속화·전송 중 강제종료
            # =========================================================
            mock.delays["payments.save"] = 2.5
            open_tab(page, "dues")
            page.click('[data-action="add-payment"]'); page.wait_for_timeout(160)
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-18")
            page.fill("#pay-amount", "7000")
            page.fill("#pay-memo", "전송중강제종료")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            # POST가 진행 중인 동안(응답 전) 이미 outbox에 영속화돼 있어야 한다
            mid = page.evaluate("(() => { const o = window.__bp.readOutbox(); return { inflight: window.__bp.bgState.inflight, out: o.map(x => ({id:x.id, action:x.action, opId:x.opId, rev:x.rev, payload:x.payload, synced: !!window.__bp.store.payments().find(p=>p.memo==='전송중강제종료')})), raw: localStorage.getItem('bluepocket.outbox.v1') }; })()")
            chk.ok("8 최초 백그라운드 전송 전에 outbox를 영속화(write-ahead, 응답 대기 중)", mid["inflight"] >= 1 and len(mid["out"]) == 1 and mid["out"][0]["action"] == "payments.save" and mid["out"][0]["opId"] and mid["out"][0]["rev"] == 1 and mid["out"][0]["payload"].get("memo") == "전송중강제종료" and mid["out"][0]["synced"], mid)
            pending_pid = mid["out"][0]["payload"].get("id")
            # 응답 전 강제 종료(재시작)
            page.reload(); wait_boot(page); page.wait_for_timeout(450)
            after_reload = page.evaluate("""(pid) => { const o = window.__bp.readOutbox(); return { out: o.length, action: o[0] && o[0].action, opId: o[0] && o[0].opId, local: !!window.__bp.store.payments().find(p => p.id === pid), memo: window.__bp.store.payments().find(p => p.id === pid)?.memo, tab: window.__bp.ui.tab, period: window.__bp.ui.expensePeriod }; }""", pending_pid)
            chk.ok("8 전송 중 강제 종료 후 재시작: 로컬 변경·대기 항목 유지, 서버 refresh가 덮지 않음", after_reload["out"] == 1 and after_reload["action"] == "payments.save" and after_reload["local"] is True and after_reload["memo"] == "전송중강제종료" and after_reload["tab"] == "home" and after_reload["period"] == "2026-12", after_reload)
            # 잠시 뒤 서버 요청이 처리되더라도 자동 재시도/refresh로 목록이 사라지면 안 된다
            page.wait_for_timeout(2300)
            mock.delays["payments.save"] = 0
            still = page.evaluate("window.__bp.readOutbox().length")
            # 원래 요청이 중단돼 서버에 없을 수도, 커밋됐을 수도 있다. 수동 재시도 후에는 정확히 1건.
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            out_txt = page.inner_text("details.acc-outbox")
            chk.ok("8 실패·중단 항목은 수동 재시도만(상태 문구에 자동 재시도 안내 없음)", still == 1 and "재시도" in out_txt and "잠시 뒤" not in page.inner_text("#sync-status") + out_txt, (still, out_txt[:180].replace("\n", " | ")))
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            srv = [v for v in mock.payments.values() if v.get("id") == pending_pid]
            chk.ok("8 수동 재시도 → 서버 성공 확인 후 제거·서버에 정확히 1건", page.evaluate("window.__bp.readOutbox().length") == 0 and len(srv) == 1 and srv[0].get("memo") == "전송중강제종료", srv)

            # ---------- 8b. 응답 유실(서버 커밋 후 응답 없음) → 수동 재시도 중복 없음 ----------
            mock.response_lost_pred = lambda action, payload: action == "payments.save" and payload.get("memo") == "응답유실입금"
            open_tab(page, "dues")
            page.click('[data-action="add-payment"]'); page.wait_for_timeout(150)
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-19")
            page.fill("#pay-amount", "6000")
            page.fill("#pay-memo", "응답유실입금")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            lost_entry = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'payments.save' && x.payload.memo === '응답유실입금')"), 4)
            wait_inflight_done(page, 4)
            lost_id = lost_entry["payload"]["id"] if lost_entry else None
            srv_after_lost = [v for v in mock.payments.values() if v.get("id") == lost_id]
            chk.ok("8 응답 유실: 서버에는 커밋됐지만 응답을 못 받아 대기 항목 유지(로컬은 즉시 저장)", len(srv_after_lost) == 1 and page.evaluate("window.__bp.readOutbox().length") >= 1 and bool(page.evaluate("window.__bp.store.payments().find(p => p.id === '%s')" % lost_id)), (len(srv_after_lost), len(outbox_entries(page))))
            mock.response_lost_pred = None
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            same_id_calls = [v for v in mock.payments.values() if v.get("memo") == "응답유실입금"]
            chk.ok("8 응답 유실 수동 재시도 → 같은 opId 중복 적용 없음(서버 1건 유지)·성공 후 제거", page.evaluate("window.__bp.readOutbox().length") == 0 and len(same_id_calls) == 1 and len([k for k in mock.payments if k == lost_id]) == 1, same_id_calls)

            # ---------- 8c. 오프라인 저장 → 재시작 → 온라인 복귀해도 자동 재시도 없음 → 수동 재시도 ----------
            mock.offline_all = True
            open_tab(page, "dues")
            page.click('[data-action="add-payment"]'); page.wait_for_timeout(150)
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-20")
            page.fill("#pay-amount", "6500")
            page.fill("#pay-memo", "오프라인입금")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            off_entry = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'payments.save' && x.payload.memo === '오프라인입금' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            chk.ok("8 오프라인 저장 → 로컬 즉시 저장·대기 항목(실패 사유)", bool(off_entry) and off_entry["lastError"] == "네트워크 오류" and page.evaluate("!!window.__bp.store.payments().find(p => p.memo === '오프라인입금')"), off_entry and off_entry.get("lastError"))
            page.reload(); wait_boot(page); page.wait_for_timeout(400)
            mock.offline_all = False
            page.evaluate("window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'));")
            page.wait_for_timeout(1200)
            chk.ok("8 재시작·온라인 복귀 뒤에도 자동 재시도 없음(대기 유지)", page.evaluate("window.__bp.readOutbox().length") == 1 and page.evaluate("window.__bp.readOutbox()[0].payload.memo === '오프라인입금'"))
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            chk.ok("8 수동 재시도 → 서버 반영·대기 제거", any(v.get("memo") == "오프라인입금" for v in mock.payments.values()) and page.evaluate("window.__bp.readOutbox().length") == 0)

            # ---------- 8d. 동시 수정(빠른 연속 수정) 직렬화·최신 유지 ----------
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            mock.delays["expenses.save"] = 0.7
            # 첫 번째 수정
            page.evaluate("window.__bp.setExpenseCardOpen('E003', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E003"]'); page.wait_for_timeout(150)
            page.fill("#exp-memo", "동시수정1")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            first_entry = page.evaluate("window.__bp.readOutbox().find(x => x.action === 'expenses.save' && x.payload.id === 'E003')")
            # 응답 전에 곧바로 두 번째 수정
            page.evaluate("window.__bp.setExpenseCardOpen('E003', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E003"]'); page.wait_for_timeout(120)
            page.fill("#exp-memo", "동시수정2")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            mid2 = page.evaluate("window.__bp.readOutbox().filter(x => x.action === 'expenses.save' && x.payload.id === 'E003')")
            chk.ok("8 같은 레코드 연속 수정은 대기 항목 1개로 최신 payload·새 opId·높은 rev로 교체", len(mid2) == 1 and mid2[0]["payload"]["memo"] == "동시수정2" and mid2[0]["opId"] != first_entry["opId"] and mid2[0]["rev"] > first_entry["rev"], (first_entry and [first_entry["opId"], first_entry["rev"]], mid2 and [(mid2[0]["opId"], mid2[0]["rev"])]))
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            mock.delays["expenses.save"] = 0
            wait_inflight_done(page, 5)
            erow = mock.expense_rows.get("E003", {})
            chk.ok("8 동시 수정 직렬화 → 서버 최종값이 최신 수정(동시수정2), 대기 0", erow.get("memo") == "동시수정2" and page.evaluate("window.__bp.readOutbox().length") == 0, erow.get("memo"))

            # ---------- 8e. 구버전(낮은 rev) 재시도 차단 ----------
            mock.offline_all = True
            page.evaluate("window.__bp.setExpenseCardOpen('E003', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E003"]'); page.wait_for_timeout(150)
            page.fill("#exp-memo", "구버전수정")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            stale_entry = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'expenses.save' && x.payload.memo === '구버전수정' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            mock.offline_all = False
            # 다른 기기가 서버에 더 높은 rev(5)로 최신 수정을 저장한 상태를 만든다
            mock.other_device_expense("E003", "최신서버수정", 5)
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("(() => { const o = window.__bp.readOutbox(); return o.length === 1 && o[0].conflict === true; })()"), 5)
            toast_now = page.inner_text("#toast")
            conflict_entry = page.evaluate("window.__bp.readOutbox()[0]")
            outbox_ui_txt = page.inner_text("details.acc-outbox")
            local_conflict = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E003').memo")
            chk.ok("8 보완 구버전 rev 재시도 → 항목 삭제·성공 처리 거부, 최신 서버 수정 유지", mock.expense_rows["E003"]["memo"] == "최신서버수정" and conflict_entry["payload"]["memo"] == "구버전수정" and local_conflict == "구버전수정", (mock.expense_rows["E003"]["memo"], conflict_entry.get("payload", {}).get("memo"), local_conflict))
            chk.ok("8 보완 충돌 상태 보존·UI 충돌 표시·성공 토스트 아님", conflict_entry.get("conflict") is True and "충돌" in (conflict_entry.get("lastError") or "") and "충돌" in outbox_ui_txt and "미전송 기록을 보냈습니다" not in toast_now, (conflict_entry.get("conflict"), conflict_entry.get("lastError"), toast_now, outbox_ui_txt[:160].replace("\n", " | ")))
            # 서버 리비전을 동기화하면 다음 수정은 더 높은 rev로 성공 (충돌 항목은 검토용으로 남기고 다음 시나리오 위해 정리)
            page.evaluate("window.__bp.refreshFromServer({quiet:true})")
            page.wait_for_timeout(350)
            rev_after = page.evaluate("window.__bp.readOpRevs()['expenses:E003']")
            chk.ok("8 refresh 후 서버 리비전(5)을 기기 카운터에 반영", rev_after >= 5, rev_after)
            page.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();")
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(300)

            # ---------- 8f. 기존 pending 데이터(구버전 outbox) 호환 마이그레이션 ----------
            page.evaluate(
                """() => {
                    const st = window.__bp.store;
                    st.ensureOtherIncomeMember();
                    // 기존 형식(opId/rev 필드 없음)의 대기 입금 1건 + 로컬 레코드
                    st.state.payments.push({ id: 'POLD', memberId: 'M02', kind: 'other', paidAt: '2026-12-21', amount: 5555, allocations: [], memo: '기존대기' });
                    st.persist();
                    const old = [{ id: 'oldob1', action: 'payments.save',
                        payload: { id: 'POLD', memberId: 'M02', kind: 'other', paidAt: '2026-12-21', amount: 5555, allocations: [], memo: '기존대기' },
                        kind: 'payment', kindLabel: '입금', amount: 5555, summary: '기존대기', at: '2026-12-21T01:00:00.000Z', attempts: 1, lastError: '네트워크 오류', imageKey: '' }];
                    localStorage.setItem('bluepocket.outbox.v1', JSON.stringify(old));
                }"""
            )
            page.reload(); wait_boot(page); page.wait_for_timeout(350)
            mig_out = page.evaluate("window.__bp.readOutbox()[0]")
            chk.ok("8 기존 pending 항목 호환 마이그레이션: payload 유지·고정 legacy opId·rev 1", mig_out and mig_out["payload"]["memo"] == "기존대기" and mig_out["opId"] == "legacy_oldob1" and mig_out["rev"] == 1 and mig_out["legacy"] is True and page.evaluate("!!window.__bp.store.payments().find(p => p.id === 'POLD')"), mig_out)
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            sent_old = [c for c in mock.calls_of("payments.save") if c[2].get("id") == "POLD"]
            chk.ok("8 기존 pending 수동 재시도 → 서버 반영·제거", bool(sent_old) and any(v.get("memo") == "기존대기" for v in mock.payments.values()) and page.evaluate("window.__bp.readOutbox().length") == 0, sent_old[-1][2] if sent_old else None)

            # =========================================================
            # Item 9. 영수증 교체(Q20)
            # =========================================================
            # 먼저 E002의 기존 영수증(FILE1)을 열어 캐시를 채운다
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            old_cache_before = page.evaluate("""async () => { const e = window.__bp.store.expenses().find(x => x.id === 'E002'); const k = window.__bp.receiptCacheKey('E002', e.receipt); const b = await window.__bp.idb.get(k); return { key: k, has: !!b }; }""")
            page.click('[data-action="view-receipt"][data-id="E002"]')
            wait_until(lambda: page.evaluate("(() => { const i = document.getElementById('zoom-img'); return !!(i && i.src && i.src.startsWith('blob:')); })()"), 4)
            page.click("#sheet-close"); page.wait_for_timeout(100)
            chk.ok("9 사전조건: FILE1 영수증 캐시 존재", old_cache_before["has"] and "FILE1" in old_cache_before["key"], old_cache_before)

            # ---------- 9a. 교체 성공: 전송 전 pending 영속화 → 새 파일·구 파일 휴지통·구 캐시 무효화 ----------
            mock.delays["receipts.upload"] = 0.8
            mock.delays["expenses.save"] = 0.4
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(180)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r1))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(150)
            pending_ctx = page.evaluate("window.__bp.openSheet && (() => { return null; })()")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            imm = page.evaluate("""async () => {
                const e = window.__bp.store.expenses().find(x => x.id === 'E002');
                const out = window.__bp.readOutbox().map(x => ({ action: x.action, opId: x.opId, rev: x.rev, imageKey: x.imageKey, payload: x.payload }));
                let blob = null; try { blob = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', e.receipt.pendingOpId)); } catch (err) {}
                return { receipt: e.receipt, out, pendingBlob: blob ? blob.size : 0 };
            }""")
            up_entry = next((x for x in imm["out"] if x["action"] == "receipts.upload"), None)
            exp_entry = next((x for x in imm["out"] if x["action"] == "expenses.save"), None)
            chk.ok("9 교체 저장 즉시: 로컬은 새 이미지·pending 유지, 기존 유효 서버 참조(FILE1) 보존", imm["receipt"] and imm["receipt"].get("pending") is True and imm["receipt"].get("id") == "FILE1" and imm["receipt"].get("uploaded") is True and imm["receipt"].get("width") and imm["receipt"]["width"] <= 1000 and imm["receipt"].get("bytes", 0) <= 380 * 1024, imm["receipt"])
            chk.ok("9 전송 전 outbox에 expenses.save → receipts.upload 의존성·교체 계약(baseFileId=FILE1, mode=replace, opId) 영속화 + opId별 pending Blob 영속화", exp_entry is not None and up_entry is not None and up_entry["payload"].get("baseFileId") == "FILE1" and up_entry["payload"].get("mode") == "replace" and up_entry["opId"] and imm["pendingBlob"] > 0 and up_entry.get("imageKey") and up_entry["opId"] in up_entry["imageKey"] and [x["action"] for x in imm["out"]][:2] == ["expenses.save", "receipts.upload"], (up_entry, imm["pendingBlob"]))
            # 업로드 응답 전에도 pending 이미지가 열려야 한다
            page.evaluate("window.__bp.openReceiptView('E002')"); page.wait_for_timeout(180)
            pending_src = page.evaluate("document.getElementById('zoom-img') && document.getElementById('zoom-img').src")
            page.click("#sheet-close"); page.wait_for_timeout(80)
            chk.ok("9 교체 전송 중 영수증 보기는 새 pending 이미지(기기) 우선 표시", bool(pending_src and pending_src.startswith("blob:")))
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 7)
            mock.delays["receipts.upload"] = 0
            mock.delays["expenses.save"] = 0
            wait_inflight_done(page, 4)
            rep1 = page.evaluate("""async () => {
                const e = window.__bp.store.expenses().find(x => x.id === 'E002');
                const oldKey = window.__bp.receiptCacheKey('E002', { id: 'FILE1' });
                const newKey = window.__bp.receiptCacheKey('E002', e.receipt);
                return { receipt: e.receipt, oldCache: !!(await window.__bp.idb.get(oldKey)), newCache: !!(await window.__bp.idb.get(newKey)), pending: !!(await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002'))), newKey };
            }""")
            new_fid = rep1["receipt"].get("id") if rep1["receipt"] else None
            uploads_e2 = mock.uploads_by_expense.get("E002", [])
            chk.ok("9 교체 성공: 새 파일ID·uploaded·pending 해제, 서버 시트 receipt_id도 새 파일", rep1["receipt"] and new_fid and new_fid != "FILE1" and rep1["receipt"].get("uploaded") is True and rep1["receipt"].get("pending") is False and mock.expense_rows["E002"]["receipt_id"] == new_fid, rep1["receipt"])
            chk.ok("9 구 FILE1 캐시 무효화·새 파일 캐시 저장·pending 정리", rep1["oldCache"] is False and rep1["newCache"] is True and rep1["pending"] is False, rep1)
            chk.ok("9 구 Drive 파일(FILE1) 휴지통 정리·별도 아카이브 없음", mock.files["FILE1"]["trashed"] is True and len(uploads_e2) == 1, (mock.files["FILE1"]["trashed"], uploads_e2))
            # 업로드 요청 payload에 계약 필드가 실렸는지 확인
            up_calls = mock.calls_of("receipts.upload")
            last_up = up_calls[-1][2] if up_calls else {}
            chk.ok("9 receipts.upload 요청에 opId·baseFileId·mode 포함(구 fileId 재사용 아님)", last_up.get("baseFileId") == "FILE1" and last_up.get("mode") == "replace" and bool(last_up.get("opId")), {k: last_up.get(k) for k in ("opId", "baseFileId", "mode")})

            # ---------- 9b. 교체 실패 보존 → 수동 재시도 시 옛 fileId를 성공으로 오인하지 않음 ----------
            mock.fail_counts["receipts.upload"] = 1
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(180)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r2))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(150)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            failed_entry = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            after_fail = page.evaluate("""async () => { const e = window.__bp.store.expenses().find(x => x.id === 'E002'); const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', e.receipt.pendingOpId)); const o = window.__bp.readOutbox().find(x => x.action === 'receipts.upload'); return { receipt: e.receipt, pendingBlob: b ? b.size : 0, entry: o && { opId: o.opId, baseFileId: o.payload.baseFileId, mode: o.payload.mode, lastError: o.lastError, imageKey: o.imageKey } }; }""")
            chk.ok("9 교체 실패: 새 pending 이미지·대기 항목 유지, 기존 유효 서버 참조(이전 새 파일) 보존", after_fail["receipt"] and after_fail["receipt"].get("pending") is True and after_fail["receipt"].get("id") == new_fid and after_fail["pendingBlob"] > 0 and after_fail["entry"] and after_fail["entry"]["baseFileId"] == new_fid and after_fail["entry"]["mode"] == "replace", after_fail)
            chk.ok("9 교체 실패 시 서버 시트·Drive 파일은 이전 유효 참조 그대로", mock.expense_rows["E002"]["receipt_id"] == new_fid and mock.files[new_fid]["trashed"] is False)
            uploads_before_retry = len(mock.uploads_by_expense.get("E002", []))
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            rep2 = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            uploads_after_retry = len(mock.uploads_by_expense.get("E002", []))
            chk.ok("9 교체 실패 수동 재시도 → 새 파일 생성·확정(옛 fileId를 성공으로 오인하지 않음)", rep2 and rep2.get("id") != new_fid and rep2.get("id") != "FILE1" and rep2.get("pending") is False and rep2.get("uploaded") is True and uploads_after_retry == uploads_before_retry + 1 and mock.expense_rows["E002"]["receipt_id"] == rep2.get("id"), rep2)
            chk.ok("9 재시도 성공 후 이전 파일(new_fid) 휴지통·새 파일 캐시", mock.files[new_fid]["trashed"] is True and page.evaluate("""async () => { const e = window.__bp.store.expenses().find(x => x.id === 'E002'); return !!(await window.__bp.idb.get(window.__bp.receiptCacheKey('E002', e.receipt))); }"""))
            cur_fid = rep2.get("id")

            # ---------- 9c. 응답 유실 교체: 같은 opId 재시도는 새 파일 재사용(중복 파일 0) ----------
            mock.response_lost_pred = lambda action, payload: action == "receipts.upload" and payload.get("baseFileId") == cur_fid
            page.click('.tab[data-tab="expense"]'); page.wait_for_timeout(160)
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(100)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(170)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r3))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(150)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            lost_up_entry = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.payload.baseFileId === '%s')" % cur_fid), 4)
            wait_inflight_done(page, 5)
            lost_up_count = len(mock.uploads_by_expense.get("E002", []))
            srv_after_lost2 = mock.expense_rows["E002"]["receipt_id"]
            lost_op_id = lost_up_entry["opId"] if lost_up_entry else None
            chk.ok("9 교체 응답 유실: 서버엔 새 파일이 붙었지만 클라이언트는 응답 못 받아 대기 유지", lost_up_entry is not None and srv_after_lost2 != cur_fid and page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload')"), (lost_up_count, srv_after_lost2))
            mock.response_lost_pred = None
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            after_lost_retry = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            chk.ok("9 같은 opId 재시도 → 응답 유실로 만든 파일 재사용(중복 파일 0), 로컬 최종 ID 일치", len(mock.uploads_by_expense.get("E002", [])) == lost_up_count and after_lost_retry and after_lost_retry.get("id") == srv_after_lost2 and after_lost_retry.get("pending") is False and mock.expense_rows["E002"]["receipt_id"] == srv_after_lost2, (len(mock.uploads_by_expense.get("E002", [])), lost_up_count, after_lost_retry))
            cur_fid = srv_after_lost2

            # ---------- 9d. 구 파일 정리(휴지통) 실패해도 교체는 성공 ----------
            mock.fail_trash = True
            page.click('.tab[data-tab="expense"]'); page.wait_for_timeout(160)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(170)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r4))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(150)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            clean9d = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.cleanup' && x.payload.expenseId === 'E002')"), 5)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 1 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            mock.fail_trash = False
            rep3 = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            chk.ok("9 구 파일 정리 실패해도 새 파일 교체·시트 갱신은 성공(cleanupFailed)", rep3 and rep3.get("id") != cur_fid and rep3.get("pending") is False and mock.expense_rows["E002"]["receipt_id"] == rep3.get("id") and mock.files[cur_fid]["trashed"] is False, (rep3, mock.files.get(cur_fid)))
            chk.ok("9d 정리 실패는 업로드와 분리된 수동 정리 대기 작업으로 보존", bool(clean9d) and clean9d.get("kindLabel") == "영수증 정리" and (clean9d.get("lastError") or "") == "", clean9d)
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"][data-id="%s"]' % clean9d["id"])
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 5)
            wait_inflight_done(page, 4)
            chk.ok("9d 수동 정리 재시도 → 구 파일만 휴지통·활성 파일 유지·재업로드 없음", mock.files[cur_fid]["trashed"] is True and mock.files[rep3["id"]]["trashed"] is False and mock.expense_rows["E002"]["receipt_id"] == rep3["id"] and page.evaluate("window.__bp.readOutbox().length") == 0)
            cur_fid = rep3.get("id")
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)

            # ---------- 9e. 구버전 교체 재시도(base 불일치) 차단 ----------
            mock.offline_all = True
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(170)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r1))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(150)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            pending_mis = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            mock.offline_all = False
            # 다른 기기가 서버 영수증을 OTHERFILE로 먼저 교체했다고 가정
            mock.files["OTHERFILE"] = {"dataUrl": jpeg_data_url((10, 10, 10)), "trashed": False}
            mock.expense_rows["E002"]["receipt_id"] = "OTHERFILE"
            mock.receipt_ops["E002"] = {"opId": "other-receipt-op", "fileId": "OTHERFILE"}
            uploads_before_mis = len(mock.uploads_by_expense.get("E002", []))
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload' && /다릅니다|BASE/.test(x.lastError || '')) || window.__bp.readOutbox().length === 0"), 5)
            after_mis = page.evaluate("window.__bp.readOutbox()")
            chk.ok("9 baseFileId 불일치(구버전 교체 재시도) → 새 파일·덮어쓰기 없이 차단, 서버는 최신 파일 유지", mock.expense_rows["E002"]["receipt_id"] == "OTHERFILE" and len(mock.uploads_by_expense.get("E002", [])) == uploads_before_mis and mock.files["OTHERFILE"]["trashed"] is False and any(x["action"] == "receipts.upload" for x in after_mis), (mock.expense_rows["E002"]["receipt_id"], uploads_before_mis, len(mock.uploads_by_expense.get("E002", [])), [x.get("lastError") for x in after_mis]))
            # 이 대기 항목은 정리해 다음 시나리오로
            page.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();")
            # 서버 상태를 최신(OTHERFILE)으로 클라이언트에 맞춘다
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(350)

            # ---------- 9f. 다른 기기 동기화 후 새 파일 사용 ----------
            ctx2 = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page2 = ctx2.new_page(); page2.on("pageerror", lambda e: errors.append("ctx2:" + str(e)))
            load_app(page2, base, mock_port)
            open_tab(page2, "expense")
            page2.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page2.wait_for_timeout(120)
            page2.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page2.wait_for_timeout(80)
            other_rec = page2.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            gets_before = len(mock.calls_of("receipts.get"))
            page2.click('[data-action="view-receipt"][data-id="E002"]')
            wait_until(lambda: page2.evaluate("(() => { const i = document.getElementById('zoom-img'); return !!(i && i.src && i.src.startsWith('blob:')); })()"), 4)
            other_metric = page2.evaluate("window.__bp.receiptMetrics[window.__bp.receiptMetrics.length - 1]")
            chk.ok("9 다른 기기: 동기화 후 새 파일ID 사용·서버에서 새 파일 받음(옛 캐시 재사용 없음)", other_rec and other_rec.get("id") == "OTHERFILE" and other_metric and other_metric.get("fileId") == "OTHERFILE" and len(mock.calls_of("receipts.get")) == gets_before + 1, (other_rec, other_metric))
            ctx2.close()

            # =========================================================
            # Item 10. 지출 정합성 — 부분 수정 보존·실패 시 로컬 대기/재시도
            # =========================================================
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            before_e1 = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E001')")
            page.evaluate("window.__bp.setExpenseCardOpen('E001', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E001"]'); page.wait_for_timeout(170)
            # 사용처·메모만 수정(품목·옵션·할인 입력칸은 건드리지 않음)
            page.fill("#exp-memo", "부분수정메모")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 5)
            wait_inflight_done(page, 4)
            after_e1 = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E001')")
            def slim_menus(ms):
                return [{"name": m["name"], "qty": m["qty"], "unitPrice": m["unitPrice"], "discount": m.get("discount"),
                         "options": [{"name": o["name"], "qty": o["qty"], "unitPrice": o["unitPrice"]} for o in (m.get("options") or [])]} for m in ms]
            chk.ok("10 부분 수정(메모만) 후 품목·옵션·할인·배송비·합계 보존(로컬)", after_e1["memo"] == "부분수정메모" and slim_menus(after_e1["menus"]) == slim_menus(before_e1["menus"]) and after_e1["deliveryFee"] == before_e1["deliveryFee"] and after_e1["total"] == before_e1["total"] == 9000, after_e1["menus"])
            srv_e1 = mock.state_expenses()
            srv_e1 = next(x for x in srv_e1 if x["id"] == "E001")
            chk.ok("10 부분 수정 후 서버 저장 품목·옵션·할인 보존(정합)", srv_e1["memo"] == "부분수정메모" and srv_e1["total"] == 9000 and len(srv_e1["menus"]) == 2 and srv_e1["menus"][0]["options"] == [] and srv_e1["menus"][1]["options"][0]["name"] == "소스" and srv_e1["menus"][1]["discount"] == 500 and srv_e1["deliveryFee"] == 1000, srv_e1)

            # 저장 실패: 서버 이전 유효 상태 유지 + 로컬 대기 수정 유지 → 수동 재시도로 반영
            mock.fail_counts["expenses.save"] = 1
            page.evaluate("window.__bp.setExpenseCardOpen('E001', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E001"]'); page.wait_for_timeout(170)
            page.fill("#exp-memo", "실패후재시도")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            fail_e = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'expenses.save' && x.payload.memo === '실패후재시도' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            local_fail = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E001')")
            srv_fail = next(x for x in mock.state_expenses() if x["id"] == "E001")
            chk.ok("10 저장 실패: 로컬 대기 수정·서버 이전 유효 상태 유지", bool(fail_e) and local_fail["memo"] == "실패후재시도" and srv_fail["memo"] == "부분수정메모" and page.evaluate("window.__bp.readOutbox().length") >= 1, (local_fail["memo"], srv_fail["memo"]))
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length") == 0, 5)
            wait_inflight_done(page, 4)
            srv_ok = next(x for x in mock.state_expenses() if x["id"] == "E001")
            chk.ok("10 수동 재시도 → 최신 수정 반영·품목/합계 정합 유지", srv_ok["memo"] == "실패후재시도" and srv_ok["total"] == 9000 and len(srv_ok["menus"]) == 2 and srv_ok["menus"][1]["discount"] == 500, srv_ok)

            # =========================================================
            # 보완 1. 영수증 교체 A/B 경합 — opId별 Blob·소유권·재시작·구버전 응답
            # =========================================================
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            wait_synced(page, 6)
            mock.delays = {}
            base11 = mock.expense_rows["E002"]["receipt_id"]
            up_calls_before = len(mock.calls_of("receipts.upload"))

            # 11a. A 업로드 지연 중 B 교체 대기 → A 완료가 B의 pending/Blob/baseFileId를 보존
            mock.delays["receipts.upload"] = 1.0
            mock.delays["expenses.save"] = 0.2
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(170)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r1))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(100)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            entry_a = page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002')")
            chk.ok("11a A 업로드 대기 항목·opId별 Blob 키 영속화", bool(entry_a) and entry_a["opId"] and entry_a["opId"] in (entry_a.get("imageKey") or ""), entry_a)
            # A 업로드 요청이 서버에서 지연 중임을 확인한 뒤 B를 큐에 넣는다
            wait_until(lambda: len(mock.calls_of("receipts.upload")) > up_calls_before, 4, 0.03)
            page.wait_for_timeout(60)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(60)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(140)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r2))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(80)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            entry_b = page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002')")
            op_b = entry_b["opId"] if entry_b else ""
            blobs_ab = page.evaluate("""async (ops) => {
                const out = {};
                for (const k of ops) out[k] = !!(await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', k)));
                return out;
            }""", [entry_a["opId"], op_b])
            chk.ok("11a B가 A 대기 항목을 교체하되 A·B 이미지는 opId별 키에 공존", bool(entry_b) and op_b != entry_a["opId"] and blobs_ab.get(entry_a["opId"]) and blobs_ab.get(op_b), (entry_a["opId"], op_b, blobs_ab))
            def after_a_state():
                return page.evaluate("""(opB) => {
                    const e = window.__bp.store.expenses().find(x => x.id === 'E002');
                    const out = window.__bp.readOutbox().filter(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002');
                    return { rid: e && e.receipt && e.receipt.id, pending: e && e.receipt && e.receipt.pending, pop: e && e.receipt && e.receipt.pendingOpId,
                             out: out.map(x => ({ opId: x.opId, baseFileId: x.payload.baseFileId, mode: x.payload.mode })) };
                }""", op_b)
            mid_state = wait_until(lambda: (lambda s: s if (s["rid"] and s["rid"] != base11 and s["pop"] == op_b and s["pending"] is True) else None)(after_a_state()), 5, 0.04)
            blobs_mid = page.evaluate("(opB) => window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', opB)).then(b => b ? b.size : 0).catch(() => 0)", op_b)
            chk.ok("11a A 완료가 B pending을 해제하지 않음·B Blob 보존", bool(mid_state) and blobs_mid > 0, (mid_state, blobs_mid))
            chk.ok("11a B의 baseFileId가 A의 새 파일로 이어짐(mode replace)", bool(mid_state) and any(o["opId"] == op_b and o["baseFileId"] == mid_state["rid"] and o["mode"] == "replace" for o in mid_state["out"]), mid_state)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 8)
            mock.delays = {}
            wait_inflight_done(page, 4)
            fin11 = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            uploads11 = mock.uploads_by_expense.get("E002", [])
            chk.ok("11a A·B 교체 모두 성공 → 최종 파일 일치·pending 해제·A 파일 휴지통", bool(fin11) and fin11.get("pending") is False and fin11.get("id") != base11 and mock.expense_rows["E002"]["receipt_id"] == fin11.get("id") and len(uploads11) >= 2 and mock.files[uploads11[-2]]["trashed"] is True, (fin11, uploads11))
            cur11 = fin11["id"]

            # 11b. 오프라인 A→B 교체 대기 → 재시작 후 수동 재시도: B 이미지 보존·업로드 1회
            mock.offline_all = True
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(160)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r3))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(80)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(150)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r4))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(80)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            b2 = page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002')")
            b2_op = b2["opId"] if b2 else ""
            b2_blob = page.evaluate("(op) => window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', op)).then(b => b ? b.size : 0).catch(() => 0)", b2_op)
            chk.ok("11b 오프라인 A→B 교체: 대기 항목 1개(B)·B 이미지 opId 키에 보존", bool(b2) and b2_blob > 0 and b2.get("imageKey", "").endswith(b2_op) and b2["payload"].get("baseFileId") == cur11, (b2 and {k: b2.get(k) for k in ("opId", "imageKey")}, b2_blob))
            page.reload(); wait_boot(page); page.wait_for_timeout(500)
            persisted = page.evaluate("""async (op) => {
                const o = window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002');
                const e = window.__bp.store.expenses().find(x => x.id === 'E002');
                const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', op));
                return { entry: o && { id: o.id, opId: o.opId, imageKey: o.imageKey, baseFileId: o.payload.baseFileId }, pending: e && e.receipt && e.receipt.pending, pop: e && e.receipt && e.receipt.pendingOpId, blob: b ? b.size : 0 };
            }""", b2_op)
            chk.ok("11b 재시작 후 B 대기 항목·pendingOpId·이미지 유지", persisted["entry"] and persisted["entry"]["opId"] == b2_op and persisted["pending"] is True and persisted["pop"] == b2_op and persisted["blob"] > 0, persisted)
            mock.offline_all = False
            up_before_b = len(mock.uploads_by_expense.get("E002", []))
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"][data-id="%s"]' % persisted["entry"]["id"])
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 8)
            wait_inflight_done(page, 4)
            fin11b = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            chk.ok("11b 재시작 후 수동 재시도 → B 이미지로 새 파일 확정(업로드 1회)", bool(fin11b) and fin11b.get("pending") is False and fin11b.get("id") != cur11 and len(mock.uploads_by_expense.get("E002", [])) == up_before_b + 1 and mock.expense_rows["E002"]["receipt_id"] == fin11b.get("id") and page.evaluate("window.__bp.readOutbox().length") == 0, (fin11b, up_before_b, len(mock.uploads_by_expense.get("E002", [])), page.evaluate("window.__bp.readOutbox().length")))
            cur11b = fin11b["id"]

            # 11c. 구버전 Apps Script 응답 {fileId: baseFileId, reused:true} 거부 → 이미지 보존·재시도 가능 실패
            wait_synced(page, 6)
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            mock.legacy_receipt_ack = True
            up_before_old = len(mock.uploads_by_expense.get("E002", []))
            page.evaluate("window.__bp.setExpenseCardOpen('E002', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E002"]'); page.wait_for_timeout(160)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r1))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.wait_for_timeout(80)
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            old_fail = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.payload.expenseId === 'E002' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            old_state = page.evaluate("""async (op) => {
                const e = window.__bp.store.expenses().find(x => x.id === 'E002');
                const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', op));
                return { receipt: e.receipt, blob: b ? b.size : 0 };
            }""", old_fail["opId"] if old_fail else "")
            chk.ok("11c 구버전 교체 응답은 거부 — 큐·pending·이미지 보존, 옛 ID로 성공 처리 안 함", bool(old_fail) and old_state["receipt"].get("pending") is True and old_state["receipt"].get("id") == cur11b and old_state["receipt"].get("pendingOpId") == old_fail["opId"] and old_state["blob"] > 0 and mock.expense_rows["E002"]["receipt_id"] == cur11b and len(mock.uploads_by_expense.get("E002", [])) == up_before_old, (old_fail, old_state, mock.expense_rows["E002"]["receipt_id"]))
            chk.ok("11c 구버전 서버 오류 문구 재시도 가능 안내", "구버전" in (old_fail.get("lastError") or "") or "확인하지 못" in (old_fail.get("lastError") or ""), old_fail.get("lastError"))
            legacy_ui = page.evaluate("window.__bp.readOutbox().length")
            mock.legacy_receipt_ack = False
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            fin11c = page.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            chk.ok("11c 서버 업데이트 후 같은 opId 재시도 → 새 파일 확정·pending 해제", legacy_ui == 1 and bool(fin11c) and fin11c.get("pending") is False and fin11c.get("id") != cur11b and mock.expense_rows["E002"]["receipt_id"] == fin11c.get("id"), fin11c)

            # =========================================================
            # 보완 2. 충돌 편집 보존 — 의존 영수증 차단·성공 건수 제외
            # =========================================================
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            wait_synced(page, 6)
            mock.offline_all = True
            page.evaluate("window.__bp.setExpenseCardOpen('E003', true)"); page.wait_for_timeout(80)
            page.click('[data-action="edit-expense"][data-id="E003"]'); page.wait_for_timeout(160)
            page.locator("input[data-receipt-input]").first.set_input_files(str(r2))
            wait_until(lambda: page.evaluate("(() => { const st = document.getElementById('ocr-status'); return st && /사진은 첨부|영수증에서 읽음|읽지 못|키를 설정/.test(st.textContent); })()"), 6)
            page.fill("#exp-memo", "충돌지출")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            open_tab(page, "dues")
            page.click('[data-action="add-payment"]'); page.wait_for_timeout(150)
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-21")
            page.fill("#pay-amount", "5100")
            page.fill("#pay-memo", "함께대기입금")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length >= 3"), 4)
            wait_inflight_done(page, 4)
            mock.other_device_expense("E003", "다른기기최신", 50)
            mock.offline_all = False
            uploads_e3_before = len(mock.uploads_by_expense.get("E003", []))
            done12 = page.evaluate("window.__bp.flushOutbox()")
            page.wait_for_timeout(200)
            out12 = page.evaluate("window.__bp.readOutbox()")
            e3_srv = mock.expense_rows.get("E003", {}).get("memo")
            pay12_ok = any(v.get("memo") == "함께대기입금" for v in mock.payments.values())
            chk.ok("12 전체 재시도 성공 건수에서 충돌 제외(독립 입금 1건만 전송)", done12 == 1 and pay12_ok and len(out12) == 2, (done12, len(out12), pay12_ok))
            eg = next((x for x in out12 if x["action"] == "expenses.save" and str(x["payload"].get("id")) == "E003"), None)
            rg = next((x for x in out12 if x["action"] == "receipts.upload" and x["payload"].get("expenseId") == "E003"), None)
            chk.ok("12 지출 저장 충돌 보존·의존 영수증 업로드 차단·최신 서버 유지", bool(eg) and eg.get("conflict") is True and eg["payload"].get("memo") == "충돌지출" and e3_srv == "다른기기최신" and bool(rg) and len(mock.uploads_by_expense.get("E003", [])) == uploads_e3_before, (eg and eg.get("conflict"), e3_srv, len(mock.uploads_by_expense.get("E003", []))))
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            chk.ok("12 설정 미전송 목록에 충돌 배지·충돌 건수 표시", "충돌" in page.inner_text("details.acc-outbox") and "충돌 1건" in page.inner_text("details.acc-outbox"), page.inner_text("details.acc-outbox")[:160].replace("\n", " | "))
            page.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();")
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(350)
            wait_synced(page, 5)

            # =========================================================
            # 보완 3. 미전송 신규 지출·입금 삭제 병합 + 서버 삭제 리비전(NOT_FOUND 포함)
            # =========================================================
            # 13a 지출
            open_tab(page, "expense")
            page.evaluate("window.__bp.ui.expensePeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            mock.offline_all = True
            page.click('[data-action="add-expense"]'); page.wait_for_timeout(180)
            page.click("#expense-mode-toggle"); page.wait_for_timeout(120)
            page.click('[data-action="exp-cat"][data-cat="general"]')
            page.fill("#exp-vendor", "병합삭제가게")
            page.fill("#exp-total", "4000")
            page.evaluate("document.querySelector('form[data-form=\"expense\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            new_exp = wait_until(lambda: page.evaluate("window.__bp.store.expenses().find(e => e.vendor === '병합삭제가게')"), 3)
            eid13 = new_exp["id"] if new_exp else ""
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().some(x => x.action === 'expenses.save' && x.payload.vendor === '병합삭제가게' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            page.evaluate("(id) => { window.__bp.setExpenseCardOpen(id, true); }", eid13)
            page.wait_for_timeout(80)
            page.click('[data-action="delete-expense"][data-id="%s"]' % eid13); page.wait_for_timeout(160)
            page.click('[data-action="confirm-ok"]'); page.wait_for_timeout(180)
            wait_until(lambda: page.evaluate("!window.__bp.store.expenses().some(e => e.id === '%s')" % eid13), 2)
            out13a = page.evaluate("window.__bp.readOutbox()")
            chk.ok("13a 미전송 신규 지출 삭제 → 대기 save와 병합(삭제 1건·rev 2)", len(out13a) == 1 and out13a[0]["action"] == "expenses.delete" and out13a[0]["payload"].get("id") == eid13 and out13a[0]["rev"] >= 2, out13a)
            mock.offline_all = False
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            st13a = mock.op_state.get("expenses:" + eid13)
            chk.ok("13a 행 없는 삭제(NOT_FOUND)도 서버 삭제 리비전 유지", st13a and st13a.get("rev") >= 2 and st13a.get("deleted") is True and eid13 not in mock.expense_rows, st13a)
            delayed13a = mock.handle({"action": "expenses.save", "token": "test-token", "payload": {
                "id": eid13, "date": "2026-12-22", "vendor": "병합삭제가게", "memo": "", "category": "general",
                "menus": [{"name": "x", "qty": 1, "unitPrice": 4000, "discount": 0, "options": []}],
                "deliveryFee": 0, "discount": 0, "discountApplied": False, "totalOnly": 0,
                "opId": "delayed-save-13a", "rev": 1}})
            chk.ok("13a 지연 도착한 save(rev 1)는 서버 삭제 리비전에 막혀 재생성 실패", delayed13a.get("ok") is False and delayed13a.get("error") == "STALE_REVISION" and eid13 not in mock.expense_rows, delayed13a)

            # 13b 입금
            open_tab(page, "dues")
            page.evaluate("window.__bp.ui.duesPeriod = '2026-12'; window.__bp.render();"); page.wait_for_timeout(120)
            mock.offline_all = True
            page.click('[data-action="add-payment"]'); page.wait_for_timeout(160)
            page.click('.member-chip[data-id="M02"]')
            page.fill("#pay-paid-at", "2026-12-23")
            page.fill("#pay-amount", "5500")
            page.fill("#pay-memo", "병합삭제입금")
            page.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            new_pay = wait_until(lambda: page.evaluate("window.__bp.store.payments().find(p => p.memo === '병합삭제입금')"), 3)
            pid13 = new_pay["id"] if new_pay else ""
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().some(x => x.action === 'payments.save' && x.payload.memo === '병합삭제입금' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            page.click('[data-action="delete-payment"][data-id="%s"]' % pid13); page.wait_for_timeout(160)
            page.click('[data-action="confirm-ok"]'); page.wait_for_timeout(180)
            wait_until(lambda: page.evaluate("!window.__bp.store.payments().some(p => p.id === '%s')" % pid13), 2)
            out13b = page.evaluate("window.__bp.readOutbox()")
            chk.ok("13b 미전송 신규 입금 삭제 → 대기 save와 병합(삭제 1건·rev 2)", len(out13b) == 1 and out13b[0]["action"] == "payments.delete" and out13b[0]["payload"].get("id") == pid13 and out13b[0]["rev"] >= 2, out13b)
            mock.offline_all = False
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            st13b = mock.op_state.get("payments:" + pid13)
            chk.ok("13b 입금도 행 없는 삭제 리비전 유지", st13b and st13b.get("rev") >= 2 and st13b.get("deleted") is True and pid13 not in mock.payments, st13b)
            delayed13b = mock.handle({"action": "payments.save", "token": "test-token", "payload": {
                "id": pid13, "memberId": "M02", "kind": "other", "paidAt": "2026-12-23", "amount": 5500,
                "allocations": [], "memo": "병합삭제입금", "opId": "delayed-save-13b", "rev": 1}})
            chk.ok("13b 지연 save(rev 1)는 입금 삭제 리비전에 막힘", delayed13b.get("ok") is False and delayed13b.get("error") == "STALE_REVISION" and pid13 not in mock.payments, delayed13b)

            # 13c. ID 없는 회원 추가 응답 유실 → 같은 opId 재시도 중복 회원 없음
            def lost_member_pred(action, payload):
                return action in ("members.save", "members.v2.save") and payload.get("name") == "중복방지회원" and not payload.get("id")
            mock.response_lost_pred = lost_member_pred
            open_tab(page, "members")
            page.click('[data-action="add-member"]'); page.wait_for_timeout(180)
            page.fill("#new-member-name", "중복방지회원")
            page.evaluate("document.querySelector('form[data-form=\"member-add\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            lost_m = wait_until(lambda: page.evaluate("window.__bp.readOutbox().find(x => x.action === 'members.save' && x.payload.name === '중복방지회원' && x.lastError)"), 4)
            wait_inflight_done(page, 4)
            chk.ok("13c 회원 추가 응답 유실: 서버엔 1명 생성·대기 항목 유지(요청 id 없음)", bool(lost_m) and "id" not in (lost_m.get("payload") or {}) and len([m for m in mock.members if m["name"] == "중복방지회원"]) == 1, (lost_m and lost_m.get("payload"), [m for m in mock.members if m["name"] == "중복방지회원"]))
            mock.response_lost_pred = None
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            page.wait_for_timeout(400); wait_inflight_done(page, 4)
            dup_count = len([m for m in mock.members if m["name"] == "중복방지회원"])
            chk.ok("13c 같은 opId 재시도 → 첫 할당 ID 반환, 회원 중복 생성 0", dup_count == 1 and len([m for m in page.evaluate("window.__bp.store.members()") if m["name"] == "중복방지회원"]) == 1, dup_count)
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(300)

            # =========================================================
            # 보완 4. 회원 로그 필터 — 로컬·수신·큐·전송 일관성
            # =========================================================
            migrated_logs = [
                {"at": "2026-12-01T00:00:00.000Z", "type": "role", "text": "직책 변경: 단장 → 단장, 고문"},
                {"at": "2026-12-03T00:00:00.000Z", "type": "info", "text": "이름 변경: 가 → 나"},
                {"at": "2026-12-04T00:00:00Z", "type": "exemption", "text": "정기회비 면제 변경: 없음 → 2027-01~2027-02 면제"},
                {"at": "2026-12-05T00:00:00Z", "type": "deactivate", "text": "비활성화 (2026-12-05 · 다음 달부터 정기회비 대상 제외)"},
            ]
            raw_logs = [
                {"at": "2026-12-01T00:00:00.000Z", "type": "role", "text": "직책·파트 변경: 일렉 · 단장 → 단장 · 고문 · 일렉 · 트럼펫"},
                {"at": "2026-12-02T00:00:00.000Z", "type": "role", "text": "직책·파트 변경: 일렉 → 드럼"},
                {"at": "2026-12-03T00:00:00.000Z", "type": "info", "text": "이름 변경: 가 → 나"},
                {"at": "2026-12-04T00:00:00Z", "type": "exemption", "text": "정기회비 면제 변경: 없음 → 2027-01~2027-02 면제"},
                {"at": "2026-12-05T00:00:00Z", "type": "deactivate", "text": "비활성화 (2026-12-05 · 다음 달부터 정기회비 대상 제외)"},
            ]
            with mock.lock:
                m02srv = next(m for m in mock.members if m["id"] == "M02")
                m02srv["changeLogs"] = copy.deepcopy(migrated_logs)
                mock.settings["memberLogs"] = {"M02": copy.deepcopy(migrated_logs)}
            page.evaluate("""(raw) => {
                const st = window.__bp.store;
                const m = st.memberById('M02');
                m.changeLogs = raw;
                st.persist();
            }""", raw_logs)
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(350)
            synced4 = page.evaluate("""() => {
                const m = window.__bp.store.memberById('M02');
                return { logs: (m.changeLogs || []).map(x => ({ at: x.at, type: x.type, text: x.text })), role: m.role };
            }""")
            texts4 = [x["text"] for x in synced4["logs"]]
            chk.ok("14 수신 동기화: 옛 파트 로그 제거·혼합 직책 변경 1회 보존·이름/면제/상태 보존", not any(("파트 변경" in t or "일렉 → 드럼" in t) for t in texts4) and sum(1 for t in texts4 if t.startswith("직책 변경: 단장 → 단장, 고문")) == 1 and any(t.startswith("이름 변경") for t in texts4) and any("면제" in t for t in texts4) and any(t.startswith("비활성화") for t in texts4), texts4)
            chk.ok("14 현재 회원 파트(역할)는 보존", synced4["role"] == "일렉, 단장", synced4["role"])
            open_tab(page, "members")
            page.click('.member-row[data-id="M02"] .member-main'); page.wait_for_timeout(180)
            page.fill("#mem-name", "김테스트수정1")
            page.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            calls4 = [c for c in mock.calls_of("members.save") if c[2].get("id") == "M02"]
            last4 = calls4[-1][2] if calls4 else {}
            sent_texts4 = [x.get("text", "") for x in (last4.get("changeLogs") or [])]
            chk.ok("14 회원 편집 전송 payload에 옛 파트 로그 없음·직책 변경 1회·이름 로그 보존", last4.get("id") == "M02" and not any(("파트 변경" in t or "일렉 → 드럼" in t) for t in sent_texts4) and sum(1 for t in sent_texts4 if t.startswith("직책 변경: 단장 → 단장, 고문")) == 1 and any(t.startswith("이름 변경") for t in sent_texts4), sent_texts4)
            srv_texts4 = [x.get("text", "") for x in (m02srv.get("changeLogs") or [])]
            chk.ok("14 편집 뒤 서버 회원 로그에도 파트 로그 복원 없음", not any(("파트 변경" in t or "일렉 → 드럼" in t) for t in srv_texts4), srv_texts4)
            # 다른 동기화·두 번째 편집도 유지
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(300)
            open_tab(page, "members")
            page.click('.member-row[data-id="M02"] .member-main'); page.wait_for_timeout(180)
            page.fill("#mem-name", "김테스트수정2")
            page.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            wait_until(lambda: page.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            srv_texts4b = [x.get("text", "") for x in (m02srv.get("changeLogs") or [])]
            chk.ok("14 두 번째 동기화·편집 후에도 파트 로그 없음·직책 변경 1회", not any(("파트 변경" in t or "일렉 → 드럼" in t) for t in srv_texts4b) and sum(1 for t in srv_texts4b if t.startswith("직책 변경: 단장 → 단장, 고문")) == 1, srv_texts4b)
            # 큐에 이미 들어가 있던 옛 로그 payload도 전송 직전 필터
            page.evaluate("""(raw) => {
                const st = window.__bp.store;
                const m = st.memberById('M02');
                window.__bp.enqueueOutbox('members.save', { id: 'M02', name: m.name, joined: m.joined, role: m.role, note: m.note || '', changeLogs: raw }, { opId: 'op-oldlog-queue' });
                window.__bp.updateSyncStatus();
            }""", raw_logs)
            page.evaluate("window.__bp.refreshFromServer({quiet:true})"); page.wait_for_timeout(200)
            open_tab(page, "settings")
            page.evaluate("document.querySelector('details.acc-outbox').open = true"); page.wait_for_timeout(120)
            page.click('[data-action="retry-outbox"]')
            wait_until(lambda: page.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page, 4)
            calls4c = [c for c in mock.calls_of("members.save") if c[2].get("opId") == "op-oldlog-queue"]
            sent4c = [x.get("text", "") for x in ((calls4c[-1][2].get("changeLogs") if calls4c else []) or [])]
            chk.ok("14 큐에 남은 옛 로그 payload도 전송 직전 필터(파트 로그 없음)", bool(calls4c) and not any(("파트 변경" in t or "일렉 → 드럼" in t) for t in sent4c) and sum(1 for t in sent4c if t.startswith("직책 변경")) == 1, sent4c)
            mig_prev = page.evaluate("""(raw) => {
                const st = window.__bp.store;
                const m = st.memberById('M02');
                const saved = (m.changeLogs || []).slice();
                m.changeLogs = raw.slice();
                const pv = st.migrateMemberLogs({ apply: false });
                const afterPreview = (m.changeLogs || []).length;
                m.changeLogs = saved;
                return { pv: { changed: pv.changed, removed: pv.removed, categories: pv.categories }, afterPreview, len: raw.length };
            }""", raw_logs)
            chk.ok("14 기기 마이그레이션 미리보기: 카테고리별 분리·이름/가입일 보존·미적용 시 원본 유지", mig_prev["pv"]["changed"] >= 1 and mig_prev["pv"]["categories"]["partOnlyRemoved"] == 1 and mig_prev["pv"]["categories"]["mixedConverted"] == 1 and mig_prev["pv"]["categories"]["nameJoinPreserved"] == 1 and mig_prev["afterPreview"] == mig_prev["len"], mig_prev)

            # =========================================================
            # 보완 7. 연도 전환(2027년 1월 + 캐시된 2026년 장부 → 2027년 장부 동기화)
            # =========================================================
            ctx3 = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            ctx3.add_init_script("""
                (() => {
                  const FIXED = new Date('2027-01-05T10:00:00+09:00').getTime();
                  const RealDate = Date;
                  class FakeDate extends RealDate {
                    constructor(...args) { if (args.length === 0) super(FIXED); else super(...args); }
                    static now() { return FIXED; }
                  }
                  window.Date = FakeDate;
                })();
            """)
            page3 = ctx3.new_page()
            page3.on("pageerror", lambda e: errors.append("ctx3:" + str(e)))
            load_app(page3, base, mock_port)
            p3_initial = page3.evaluate("({tab: window.__bp.ui.tab, home: window.__bp.ui.homePeriod, dues: window.__bp.ui.duesPeriod, expense: window.__bp.ui.expensePeriod, year: window.__bp.store.year(), cal: window.__bp.currentCalendarPeriod()})")
            chk.ok("15 2027년 1월 + 캐시된 2026년 장부: 장부 연도 밖 달력 월은 유효 월(2026-12)로 고정", p3_initial["year"] == 2026 and p3_initial["home"] == "2026-12" and p3_initial["dues"] == "2026-12" and p3_initial["expense"] == "2026-12", p3_initial)
            open_tab(page3, "dues")
            chk.ok("15 화면 라벨도 기간에서 파생(2026년 12월)", "2026년 12월" in page3.inner_text(".month-nav-label"), page3.inner_text(".month-nav-label"))
            # 2027년 장부 동기화
            with mock.lock:
                mock.meta["year"] = 2027
                mock.payments["P202701"] = {"id": "P202701", "memberId": "M02", "kind": "other", "eventId": "", "paidAt": "2027-01-02", "amount": 40000, "allocations": [], "memo": "2027년 첫 입금"}
            page3.evaluate("window.__bp.refreshFromServer({quiet:true})"); page3.wait_for_timeout(450)
            p3_sync = page3.evaluate("({year: window.__bp.store.year(), home: window.__bp.ui.homePeriod, dues: window.__bp.ui.duesPeriod, expense: window.__bp.ui.expensePeriod, label: document.querySelector('.month-nav-label')?.innerText || ''})")
            chk.ok("15 2027년 장부 동기화 후 기간이 새 장부 연도·달력 월(2027-01)로 함께 이동", p3_sync["year"] == 2027 and p3_sync["home"] == "2027-01" and p3_sync["dues"] == "2027-01" and p3_sync["expense"] == "2027-01", p3_sync)
            open_tab(page3, "dues")
            dues3 = page3.inner_text("#view")
            dues3_stats = page3.evaluate("[...document.querySelectorAll('.stat-grid .stat')].map(s => s.innerText.replace(/\\n/g, ' '))")
            chk.ok("15 회비 진입: '2027년 1월' 라벨·'2027년 전체 회비 수입 40,000원' 일치(2026년 1월 없음)", "2027년 1월" in page3.inner_text(".month-nav-label") and "2026년 1월" not in dues3 and any("2027년 전체 회비 수입" in s and "40,000원" in s for s in dues3_stats) and any("1월 전체 회비 수입" in s and "40,000원" in s for s in dues3_stats), dues3_stats)
            # 탭 안 의도적 이동 보존 + 같은 장부 연도 재동기화에도 유지
            page3.click('[data-action="month"][data-scope="dues"][data-dir="1"]'); page3.wait_for_timeout(120)
            chk.ok("15 새 장부 연도 안에서 월 이동(2027-02) 유지", page3.evaluate("window.__bp.ui.duesPeriod") == "2027-02" and "2027년 2월" in page3.inner_text(".month-nav-label"))
            page3.evaluate("window.__bp.refreshFromServer({quiet:true})"); page3.wait_for_timeout(350)
            chk.ok("15 같은 장부 연도 재동기화는 의도적 탐색 월(2027-02)을 유지", page3.evaluate("window.__bp.ui.duesPeriod") == "2027-02", page3.evaluate("window.__bp.ui.duesPeriod"))
            miss = page3.evaluate("""() => {
                const st = window.__bp.store;
                const savedYear = st.state.meta.year;
                st.state.meta.year = null;
                const explicit = window.__bp.periodForToday('2027-01-05', null);
                const undef = window.__bp.periodForToday('2027-01-05', undefined);
                const none = window.__bp.periodForToday('2027-01-05');
                const ly = window.__bp.currentLedgerYear();
                window.__bp.render();
                const label = document.querySelector('.month-nav-label')?.innerText || '';
                const persisted = window.__bp.syncPeriodsWithLedgerYear();
                st.state.meta.year = savedYear;
                window.__bp.render();
                return { explicit, undef, none, ly, label, persisted };
            }""")
            chk.ok("15 장부 연도 미제공: 달력 월 그대로 명시 반환·라벨은 기간 연도로 표시(undefined 없음)", miss["explicit"] == "2027-01" and miss["undef"] == "2027-01" and miss["none"] == "2027-01" and miss["ly"] is None and "undefined" not in miss["label"] and "2027년 2월" in miss["label"] and miss["persisted"] is False, miss)
            ctx3.close()

            # =========================================================
            # 보완 2-1 (#8) 두 오프라인 신규 회원 생성 — 재시작·응답 유실 포함 정확히 1회씩
            # =========================================================
            ctx4 = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page4 = ctx4.new_page(); page4.on("pageerror", lambda e: errors.append("ctx4:" + str(e)))
            load_app(page4, base, mock_port)
            wait_synced(page4, 6)
            mock.offline_all = True
            open_tab(page4, "members")
            for nm in ["오프라인신규A", "오프라인신규B"]:
                page4.click('[data-action="add-member"]'); page4.wait_for_timeout(160)
                page4.fill("#new-member-name", nm)
                page4.evaluate("document.querySelector('form[data-form=\"member-add\"]').requestSubmit()")
                wait_until(lambda: page4.evaluate("document.getElementById('sheet').hidden"), 2)
                page4.wait_for_timeout(120)
            wait_until(lambda: page4.evaluate("window.__bp.readOutbox().filter(x => x.action === 'members.save').length >= 2"), 4)
            wait_inflight_done(page4, 4)
            out4 = page4.evaluate("window.__bp.readOutbox().filter(x => x.action === 'members.save')")
            chk.ok("16 두 오프라인 신규 회원: 서로 다른 outbox 항목·opId·tempId로 분리(합쳐지지 않음)",
                   len(out4) == 2 and out4[0]["opId"] != out4[1]["opId"] and out4[0]["id"] != out4[1]["id"]
                   and bool(out4[0]["payload"].get("tempId")) and bool(out4[1]["payload"].get("tempId"))
                   and out4[0]["payload"]["tempId"] != out4[1]["payload"]["tempId"]
                   and "id" not in out4[0]["payload"] and "id" not in out4[1]["payload"], out4)
            tempA4, tempB4 = out4[0]["payload"]["tempId"], out4[1]["payload"]["tempId"]
            opA4, opB4 = out4[0]["opId"], out4[1]["opId"]
            page4.reload(); wait_boot(page4); page4.wait_for_timeout(450)
            after4 = page4.evaluate("window.__bp.readOutbox().filter(x => x.action === 'members.save')")
            chk.ok("16 앱 재시작 뒤에도 두 신규 회원 대기 항목·opId·tempId 유지",
                   len(after4) == 2 and sorted(x["opId"] for x in after4) == sorted([opA4, opB4])
                   and sorted(x["payload"]["tempId"] for x in after4) == sorted([tempA4, tempB4]), after4)
            mock.offline_all = False
            mock.response_lost_pred = lambda action, payload: action == "members.save" and not payload.get("id") and payload.get("name") == "오프라인신규B"
            open_tab(page4, "settings")
            page4.evaluate("document.querySelector('details.acc-outbox').open = true"); page4.wait_for_timeout(120)
            page4.click("#outbox-flush-all")
            wait_until(lambda: page4.evaluate("window.__bp.readOutbox().some(x => x.action === 'members.save' && x.lastError)"), 5)
            wait_inflight_done(page4, 4)
            mid4 = page4.evaluate("window.__bp.readOutbox()")
            chk.ok("16 전체 재시도 중 응답 유실: 서버엔 B 1명 생성·클라이언트는 B 항목 유지(A는 전송 완료)",
                   len([m for m in mock.members if m["name"] == "오프라인신규A"]) == 1
                   and len([m for m in mock.members if m["name"] == "오프라인신규B"]) == 1
                   and len(mid4) == 1 and mid4[0]["payload"].get("name") == "오프라인신규B" and mid4[0]["opId"] == opB4,
                   (mid4, [m["name"] for m in mock.members][-4:]))
            mock.response_lost_pred = None
            page4.evaluate("document.querySelector('details.acc-outbox').open = true"); page4.wait_for_timeout(100)
            page4.click("#outbox-flush-all")
            wait_until(lambda: page4.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page4, 4)
            page4.wait_for_timeout(250)
            srvA4 = [m for m in mock.members if m["name"] == "오프라인신규A"]
            srvB4 = [m for m in mock.members if m["name"] == "오프라인신규B"]
            local4 = page4.evaluate("window.__bp.store.members().filter(m => m.name === '오프라인신규A' || m.name === '오프라인신규B').map(m => ({id: m.id, name: m.name}))")
            chk.ok("16 응답 유실 뒤 같은 opId 재시도 → 서로 다른 2명 정확히 1회씩 생성·큐 비움",
                   len(srvA4) == 1 and len(srvB4) == 1 and srvA4[0]["id"] != srvB4[0]["id"]
                   and page4.evaluate("window.__bp.readOutbox().length") == 0
                   and sorted(m["id"] for m in local4) == sorted([srvA4[0]["id"], srvB4[0]["id"]]), (srvA4, srvB4, local4))
            ctx4.close()

            # =========================================================
            # 보완 2-2 (#8) 개별 재시도 시 서버 할당 ID 유실·후속 입금 UNKNOWN_MEMBER 방지
            # =========================================================
            ctx5 = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page5 = ctx5.new_page(); page5.on("pageerror", lambda e: errors.append("ctx5:" + str(e)))
            load_app(page5, base, mock_port)
            wait_synced(page5, 6)
            mock.offline_all = True
            open_tab(page5, "members")
            page5.click('[data-action="add-member"]'); page5.wait_for_timeout(160)
            page5.fill("#new-member-name", "개별재시도회원")
            page5.evaluate("document.querySelector('form[data-form=\"member-add\"]').requestSubmit()")
            wait_until(lambda: page5.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page5.evaluate("window.__bp.readOutbox().some(x => x.action === 'members.save' && x.payload.name === '개별재시도회원')"), 4)
            wait_inflight_done(page5, 4)
            temp5 = page5.evaluate("window.__bp.store.members().find(m => m.name === '개별재시도회원').id")
            create5 = page5.evaluate("window.__bp.readOutbox().find(x => x.action === 'members.save' && x.payload.name === '개별재시도회원')")
            chk.ok("17a 오프라인 신규 회원: outbox 생성 항목에 tempId·opId, payload에 서버 id 없음",
                   bool(create5) and create5["payload"].get("tempId") == temp5 and "id" not in create5["payload"] and bool(create5["opId"]), (temp5, create5))
            open_tab(page5, "members")
            page5.click('.member-row[data-id="%s"] .member-main' % temp5); page5.wait_for_timeout(180)
            page5.fill("#mem-name", "개별재시도회원수정")
            page5.evaluate("document.querySelector('form[data-form=\"member-edit\"]').requestSubmit()")
            wait_until(lambda: page5.evaluate("document.getElementById('sheet').hidden"), 2)
            page5.wait_for_timeout(120)
            open_tab(page5, "dues")
            page5.evaluate("window.__bp.ui.duesPeriod = '2026-12'; window.__bp.render();"); page5.wait_for_timeout(120)
            page5.click('[data-action="add-payment"]'); page5.wait_for_timeout(160)
            page5.click('.member-chip[data-id="%s"]' % temp5)
            page5.fill("#pay-paid-at", "2026-12-22"); page5.fill("#pay-amount", "2222"); page5.fill("#pay-memo", "재시도전입금")
            page5.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page5.evaluate("document.getElementById('sheet').hidden"), 2); page5.wait_for_timeout(120)
            page5.click('[data-action="add-payment"]'); page5.wait_for_timeout(160)
            page5.click('.member-chip[data-id="M02"]')
            page5.fill("#pay-paid-at", "2026-12-22"); page5.fill("#pay-amount", "1234"); page5.fill("#pay-memo", "무관대기입금")
            page5.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page5.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: page5.evaluate("window.__bp.readOutbox().length >= 4"), 4)
            wait_inflight_done(page5, 4)
            pre5 = page5.evaluate("window.__bp.readOutbox().map(x => ({id:x.id, action:x.action, opId:x.opId, payload:x.payload}))")
            payBefore5 = next((x for x in pre5 if x["action"] == "payments.save" and x["payload"].get("memo") == "재시도전입금"), None)
            editBefore5 = next((x for x in pre5 if x["action"] == "members.save" and x["payload"].get("id") == temp5), None)
            chk.ok("17b 오프라인 대기: 생성 + 회원 편집(id=tempId) + 후속 입금(memberId=tempId) + 무관 입금이 큐에 공존",
                   len(pre5) == 4 and payBefore5 is not None and payBefore5["payload"].get("memberId") == temp5
                   and editBefore5 is not None and editBefore5["payload"].get("name") == "개별재시도회원수정", pre5)
            page5.reload(); wait_boot(page5); page5.wait_for_timeout(450)
            after5 = page5.evaluate("window.__bp.readOutbox().map(x => ({id:x.id, action:x.action, payload:x.payload}))")
            chk.ok("17c 재시작 뒤에도 생성·편집·입금 대기 유지(임시ID 참조 그대로)",
                   len(after5) == 4 and any(x["action"] == "members.save" and not x["payload"].get("id") and x["payload"].get("tempId") == temp5 for x in after5)
                   and any(x["action"] == "payments.save" and x["payload"].get("memo") == "재시도전입금" and x["payload"].get("memberId") == temp5 for x in after5), after5)
            mock.offline_all = False
            open_tab(page5, "settings")
            page5.evaluate("document.querySelector('details.acc-outbox').open = true"); page5.wait_for_timeout(120)
            page5.click('[data-action="retry-outbox"][data-id="%s"]' % create5["id"])
            wait_until(lambda: page5.evaluate("(id) => !window.__bp.readOutbox().some(x => x.id === id)", create5["id"]), 5)
            wait_inflight_done(page5, 4)
            srvMem5 = [m for m in mock.members if m["name"] in ("개별재시도회원", "개별재시도회원수정")]
            map5 = page5.evaluate("window.__bp.readIdMap()")
            mid5 = page5.evaluate("window.__bp.readOutbox().map(x => ({id:x.id, action:x.action, payload:x.payload}))")
            editMid5 = next((x for x in mid5 if x["action"] == "members.save" and x["payload"].get("name") == "개별재시도회원수정"), None)
            payMid5 = next((x for x in mid5 if x["action"] == "payments.save" and x["payload"].get("memo") == "재시도전입금"), None)
            chk.ok("17d 개별 재시도 성공 → tempId→서버ID 매핑 영속화·서버에 회원 1명",
                   len(srvMem5) == 1 and bool(map5.get(temp5)) and map5[temp5]["serverId"] == srvMem5[0]["id"], (srvMem5, map5.get(temp5)))
            chk.ok("17e 재시도 직후 로컬 참조·대기 편집·대기 입금·무관 입금이 서버 ID로 일괄 치환(이름 매칭 아님)",
                   page5.evaluate("(tid) => !window.__bp.store.members().some(m => m.id === tid)", temp5)
                   and page5.evaluate("(sid) => window.__bp.store.members().some(m => m.id === sid && m.name === '개별재시도회원수정')", srvMem5[0]["id"])
                   and editMid5 is not None and editMid5["payload"].get("id") == srvMem5[0]["id"]
                   and payMid5 is not None and payMid5["payload"].get("memberId") == srvMem5[0]["id"]
                   and any(x["action"] == "payments.save" and x["payload"].get("memo") == "무관대기입금" and x["payload"].get("memberId") == "M02" for x in mid5), (editMid5, payMid5, mid5))
            open_tab(page5, "settings")
            page5.evaluate("document.querySelector('details.acc-outbox').open = true"); page5.wait_for_timeout(120)
            page5.click('[data-action="retry-outbox"][data-id="%s"]' % payMid5["id"])
            wait_until(lambda: page5.evaluate("(id) => !window.__bp.readOutbox().some(x => x.id === id)", payMid5["id"]), 5)
            wait_inflight_done(page5, 4)
            srvPay5 = [p for p in mock.payments.values() if p.get("memo") == "재시도전입금"]
            chk.ok("17f 개별 재시도 후 후속 입금(재시도 전 입력)이 UNKNOWN_MEMBER 없이 서버 반영",
                   len(srvPay5) == 1 and srvPay5[0]["memberId"] == srvMem5[0]["id"] and srvPay5[0]["amount"] == 2222, srvPay5)
            open_tab(page5, "dues")
            page5.evaluate("window.__bp.ui.duesPeriod = '2026-12'; window.__bp.render();"); page5.wait_for_timeout(120)
            page5.click('[data-action="add-payment"]'); page5.wait_for_timeout(160)
            page5.click('.member-chip[data-id="%s"]' % srvMem5[0]["id"])
            page5.fill("#pay-paid-at", "2026-12-22"); page5.fill("#pay-amount", "3333"); page5.fill("#pay-memo", "재시도후입금")
            page5.evaluate("document.querySelector('form[data-form=\"payment\"]').requestSubmit()")
            wait_until(lambda: page5.evaluate("document.getElementById('sheet').hidden"), 2)
            wait_until(lambda: any(p.get("memo") == "재시도후입금" for p in mock.payments.values()), 5)
            wait_inflight_done(page5, 5)
            srvPay5b = [p for p in mock.payments.values() if p.get("memo") == "재시도후입금"]
            chk.ok("17g 개별 재시도 후 새로 입력한 입금도 서버 ID로 정상 반영",
                   len(srvPay5b) == 1 and srvPay5b[0]["memberId"] == srvMem5[0]["id"]
                   and any(c for c in mock.calls_of("payments.save") if c[2].get("memo") == "재시도후입금" and c[2].get("memberId") == srvMem5[0]["id"])
                   and page5.evaluate("!window.__bp.readOutbox().some(x => x.payload && x.payload.memo === '재시도후입금')"), srvPay5b)
            open_tab(page5, "settings")
            page5.evaluate("document.querySelector('details.acc-outbox').open = true"); page5.wait_for_timeout(120)
            page5.click("#outbox-flush-all")
            wait_until(lambda: page5.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page5, 4)
            srvMem5b = next(m for m in mock.members if m["id"] == srvMem5[0]["id"])
            chk.ok("17h 남은 대기 편집·무관 입금까지 전체 재시도 → 편집 반영·큐 비움·UNKNOWN_MEMBER 오류 없음",
                   srvMem5b["name"] == "개별재시도회원수정"
                   and any(p.get("memo") == "무관대기입금" for p in mock.payments.values())
                   and page5.evaluate("window.__bp.readOutbox().length") == 0, (srvMem5b, page5.evaluate("window.__bp.readOutbox()")))
            ctx5.close()

            # =========================================================
            # 보완 2-3 (#9) 연속 영수증 교체 A 응답 유실 → B 개별/전체 재시도
            # =========================================================
            with mock.lock:
                mock.meta["year"] = 2026
            ctx6 = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page6 = ctx6.new_page(); page6.on("pageerror", lambda e: errors.append("ctx6:" + str(e)))
            load_app(page6, base, mock_port)
            wait_synced(page6, 6)
            f1_18 = mock.expense_rows["E002"]["receipt_id"]
            mock.response_lost_pred = lambda action, payload: action == "receipts.upload" and payload.get("baseFileId") == f1_18
            set_expense_month_open(page6, "E002")
            save_expense_receipt(page6, "E002", r1)
            aFail18 = wait_until(lambda: page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 5)
            wait_inflight_done(page6, 5)
            mock.response_lost_pred = None
            f2_18 = mock.expense_rows["E002"]["receipt_id"]
            opA18 = aFail18["opId"] if aFail18 else ""
            chk.ok("18a A 커밋 뒤 응답 유실: 서버 파일은 F2로 바뀌었지만 클라이언트는 A 대기·기준 F1 유지",
                   bool(aFail18) and f2_18 != f1_18 and mock.files[f2_18]["trashed"] is False
                   and page6.evaluate("window.__bp.readOutbox().length") == 1, (opA18, f1_18, f2_18))
            set_expense_month_open(page6, "E002")
            save_expense_receipt(page6, "E002", r2)
            bFail18 = wait_until(lambda: page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 5)
            wait_inflight_done(page6, 5)
            opB18 = bFail18["opId"] if bFail18 else ""
            blobsBefore18 = page6.evaluate("""async (ops) => { const o = {}; for (const op of ops) { const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', op)); o[op] = b ? b.size : 0; } return o; }""", [opA18, opB18])
            chk.ok("18b A 대체 후 B 대기: B가 A의 opId 사슬(predecessorOpIds)·대체 이미지 키를 보존하고 F1 기준으로 막힘",
                   bool(bFail18) and opB18 != opA18 and bFail18["payload"].get("baseFileId") == f1_18
                   and opA18 in (bFail18.get("predecessorOpIds") or []) and len(bFail18.get("supersededImageKeys") or []) >= 1
                   and blobsBefore18.get(opA18, 0) > 0 and blobsBefore18.get(opB18, 0) > 0,
                   (bFail18 and {k: bFail18.get(k) for k in ("opId", "predecessorOpIds", "supersededImageKeys")}, blobsBefore18))
            upBeforeRetry18 = len(mock.uploads_by_expense.get("E002", []))
            page6.reload(); wait_boot(page6); page6.wait_for_timeout(500)
            persist18 = page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload')")
            chk.ok("18c 재시작 뒤에도 B의 predecessorOpIds·baseFileId(F1)·pending 이미지 유지",
                   bool(persist18) and persist18["opId"] == opB18 and persist18["payload"].get("baseFileId") == f1_18
                   and opA18 in (persist18.get("predecessorOpIds") or []),
                   persist18 and {k: persist18.get(k) for k in ("opId", "predecessorOpIds", "baseFileId")})
            open_tab(page6, "settings")
            page6.evaluate("document.querySelector('details.acc-outbox').open = true"); page6.wait_for_timeout(120)
            page6.click('[data-action="retry-outbox"][data-id="%s"]' % persist18["id"])
            wait_until(lambda: page6.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 7)
            wait_inflight_done(page6, 5)
            fin18 = page6.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            f3_18 = mock.expense_rows["E002"]["receipt_id"]
            recCalls18 = [c for c in mock.calls_of("receipts.upload") if "reconcile" in (c[2] or {}) and c[2].get("opId") == opA18]
            upAfter18 = len(mock.uploads_by_expense.get("E002", []))
            blobsAfter18 = page6.evaluate("""async (ops) => { const o = {}; for (const op of ops) { const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E002', op)); o[op] = b ? b.size : 0; } return o; }""", [opA18, opB18])
            chk.ok("18d 개별 재시도: 증명된 A만 reconcile → B를 정확히 1회 업로드(F3)·시트/로컬 일치",
                   len(recCalls18) == 1 and upAfter18 == upBeforeRetry18 + 1 and f3_18 != f2_18 and f3_18 != f1_18
                   and bool(fin18) and fin18.get("id") == f3_18 and fin18.get("pending") is False and fin18.get("uploaded") is True
                   and mock.files[f3_18]["trashed"] is False, (len(recCalls18), upBeforeRetry18, upAfter18, fin18))
            chk.ok("18e B 성공 뒤 대체된 A·B pending blob 모두 제거(잔류 0)·구 F2 정리·대기 정리 작업 없음",
                   blobsAfter18.get(opA18, 0) == 0 and blobsAfter18.get(opB18, 0) == 0
                   and mock.files[f2_18]["trashed"] is True and page6.evaluate("window.__bp.readOutbox().length") == 0,
                   (blobsAfter18, mock.files[f2_18]["trashed"]))

            # ---------- 18f. 전체 재시도 경로 ----------
            fbase18f = f3_18
            up0_18f = len(mock.uploads_by_expense.get("E002", []))
            mock.response_lost_pred = lambda action, payload: action == "receipts.upload" and payload.get("baseFileId") == fbase18f
            set_expense_month_open(page6, "E002")
            save_expense_receipt(page6, "E002", r3)
            aFail18f = wait_until(lambda: page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 5)
            wait_inflight_done(page6, 5)
            mock.response_lost_pred = None
            fmid18f = mock.expense_rows["E002"]["receipt_id"]
            opA18f = aFail18f["opId"] if aFail18f else ""
            set_expense_month_open(page6, "E002")
            save_expense_receipt(page6, "E002", r4)
            bFail18f = wait_until(lambda: page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 5)
            wait_inflight_done(page6, 5)
            page6.reload(); wait_boot(page6); page6.wait_for_timeout(500)
            open_tab(page6, "settings")
            page6.evaluate("document.querySelector('details.acc-outbox').open = true"); page6.wait_for_timeout(120)
            page6.click("#outbox-flush-all")
            wait_until(lambda: page6.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 7)
            wait_inflight_done(page6, 5)
            fin18f = page6.evaluate("window.__bp.store.expenses().find(x => x.id === 'E002').receipt")
            fend18f = mock.expense_rows["E002"]["receipt_id"]
            recCalls18f = [c for c in mock.calls_of("receipts.upload") if "reconcile" in (c[2] or {}) and c[2].get("opId") == opA18f]
            chk.ok("18f 전체 재시도 경로도 A reconcile 후 B를 정확히 1회 업로드(F4)·시트/로컬 일치",
                   bool(bFail18f) and fmid18f != fbase18f and len(recCalls18f) == 1
                   and len(mock.uploads_by_expense.get("E002", [])) == up0_18f + 2
                   and fend18f != fmid18f and bool(fin18f) and fin18f.get("id") == fend18f and fin18f.get("pending") in (False, None)
                   and page6.evaluate("window.__bp.readOutbox().length") == 0,
                   (len(recCalls18f), up0_18f, len(mock.uploads_by_expense.get("E002", [])), fin18f))

            # ---------- 18g. 다른 기기 변경에 대한 보호 유지 ----------
            fbase18g = fend18f
            mock.response_lost_pred = lambda action, payload: action == "receipts.upload" and payload.get("baseFileId") == fbase18g
            set_expense_month_open(page6, "E002")
            save_expense_receipt(page6, "E002", r1)
            aFail18g = wait_until(lambda: page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 5)
            wait_inflight_done(page6, 5)
            mock.response_lost_pred = None
            set_expense_month_open(page6, "E002")
            save_expense_receipt(page6, "E002", r2)
            bFail18g = wait_until(lambda: page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.lastError)"), 5)
            wait_inflight_done(page6, 5)
            mock.files["OTHERFILE2"] = {"dataUrl": jpeg_data_url((5, 5, 5)), "trashed": False}
            mock.expense_rows["E002"]["receipt_id"] = "OTHERFILE2"
            mock.receipt_ops["E002"] = {"opId": "other-device-op2", "fileId": "OTHERFILE2", "replacedFileId": "", "cleanupFailed": False, "pendingCleanup": []}
            upBefore18g = len(mock.uploads_by_expense.get("E002", []))
            page6.reload(); wait_boot(page6); page6.wait_for_timeout(500)
            open_tab(page6, "settings")
            page6.evaluate("document.querySelector('details.acc-outbox').open = true"); page6.wait_for_timeout(120)
            retry18g = page6.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload')")
            page6.click('[data-action="retry-outbox"][data-id="%s"]' % retry18g["id"])
            wait_until(lambda: page6.evaluate("window.__bp.readOutbox().some(x => x.action === 'receipts.upload' && /다릅니다/.test(x.lastError || ''))"), 6)
            wait_inflight_done(page6, 5)
            out18g = page6.evaluate("window.__bp.readOutbox()")
            chk.ok("18g 다른 기기 변경 보호: 증명 안 되는 전임 작업은 reconcile 거절·B 덮어쓰기 없음·최신 파일 유지",
                   mock.expense_rows["E002"]["receipt_id"] == "OTHERFILE2" and mock.files["OTHERFILE2"]["trashed"] is False
                   and len(mock.uploads_by_expense.get("E002", [])) == upBefore18g
                   and any(x["action"] == "receipts.upload" for x in out18g),
                   (mock.expense_rows["E002"]["receipt_id"], upBefore18g, len(mock.uploads_by_expense.get("E002", [])), [x.get("lastError") for x in out18g]))
            page6.evaluate("window.__bp.writeOutbox([]); window.__bp.updateSyncStatus();")
            page6.evaluate("window.__bp.refreshFromServer({quiet:true})"); page6.wait_for_timeout(400)
            ctx6.close()

            # =========================================================
            # 보완 2-4 (#9) 대체된 구 사진 정리 대기·수동 정리·오프라인 pending blob 제거
            # =========================================================
            ctx7 = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
            page7 = ctx7.new_page(); page7.on("pageerror", lambda e: errors.append("ctx7:" + str(e)))
            load_app(page7, base, mock_port)
            wait_synced(page7, 6)
            set_expense_month_open(page7, "E003")
            save_expense_receipt(page7, "E003", r1)
            wait_until(lambda: page7.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page7, 4)
            e3_1 = mock.expense_rows["E003"]["receipt_id"]
            chk.ok("19a 사전: E003 초기 영수증 F1 업로드", bool(e3_1) and mock.files[e3_1]["trashed"] is False, e3_1)
            mock.fail_trash = True
            set_expense_month_open(page7, "E003")
            save_expense_receipt(page7, "E003", r2)
            cleanTask19 = wait_until(lambda: page7.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.cleanup' && x.payload.expenseId === 'E003')"), 5)
            wait_until(lambda: page7.evaluate("window.__bp.readOutbox().length === 1 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page7, 4)
            e3_2 = mock.expense_rows["E003"]["receipt_id"]
            chk.ok("19b F1→F2 구 파일 휴지통 실패: 새 파일 F2 확정·업로드 성공, 구 F1 잔존",
                   e3_2 != e3_1 and mock.files[e3_2]["trashed"] is False and mock.files[e3_1]["trashed"] is False
                   and page7.evaluate("window.__bp.store.expenses().find(x => x.id === 'E003').receipt.pending") is False, (e3_1, e3_2))
            chk.ok("19c 정리 실패가 업로드와 분리된 수동 정리 대기 작업으로 보존",
                   bool(cleanTask19) and cleanTask19.get("kindLabel") == "영수증 정리" and (cleanTask19.get("lastError") or "") == ""
                   and page7.evaluate("window.__bp.readOutbox().length") == 1
                   and page7.evaluate("window.__bp.store.expenses().find(x => x.id === 'E003').receipt.id") == e3_2, cleanTask19)
            open_tab(page7, "settings")
            page7.evaluate("document.querySelector('details.acc-outbox').open = true"); page7.wait_for_timeout(120)
            chk.ok("19d 설정 미전송 목록에 '영수증 정리' 대기·재시도 버튼 표시",
                   "영수증 정리" in page7.inner_text("details.acc-outbox") and page7.locator('[data-action="retry-outbox"][data-id="%s"]' % cleanTask19["id"]).count() == 1,
                   page7.inner_text("details.acc-outbox")[:180].replace("\n", " | "))
            mock.fail_trash = False
            set_expense_month_open(page7, "E003")
            save_expense_receipt(page7, "E003", r3)
            wait_until(lambda: page7.evaluate("window.__bp.readOutbox().filter(x => x.action === 'receipts.cleanup').length === 1 && window.__bp.readOutbox().length === 1 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page7, 4)
            e3_3 = mock.expense_rows["E003"]["receipt_id"]
            st19 = mock.receipt_ops.get("E003", {})
            chk.ok("19e F2→F3 성공 뒤에도 F1 정리 대기 유지(F2는 휴지통)·현재 파일 F3",
                   e3_3 != e3_2 and mock.files[e3_3]["trashed"] is False and mock.files[e3_2]["trashed"] is True
                   and mock.files[e3_1]["trashed"] is False and e3_1 in (st19.get("pendingCleanup") or [])
                   and st19.get("cleanupFailed") is True, (e3_1, e3_2, e3_3, st19))
            upBefore19 = len(mock.uploads_by_expense.get("E003", []))
            open_tab(page7, "settings")
            page7.evaluate("document.querySelector('details.acc-outbox').open = true"); page7.wait_for_timeout(120)
            page7.click('[data-action="retry-outbox"][data-id="%s"]' % cleanTask19["id"])
            wait_until(lambda: page7.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page7, 4)
            alive19 = [fid for fid in (e3_1, e3_2, e3_3) if not mock.files[fid]["trashed"]]
            clCalls19 = mock.calls_of("receipts.cleanup")
            fin19 = page7.evaluate("window.__bp.store.expenses().find(x => x.id === 'E003').receipt")
            chk.ok("19f 수동 정리 재시도: 구 F1만 휴지통·활성 F3 유지·시트/로컬 참조 그대로·재업로드 0",
                   mock.files[e3_1]["trashed"] is True and mock.files[e3_3]["trashed"] is False and alive19 == [e3_3]
                   and mock.expense_rows["E003"]["receipt_id"] == e3_3 and bool(fin19) and fin19.get("id") == e3_3
                   and len(mock.uploads_by_expense.get("E003", [])) == upBefore19
                   and len(clCalls19) >= 1 and page7.evaluate("window.__bp.readOutbox().length") == 0, (alive19, len(clCalls19), upBefore19))

            # ---------- 19g. 오프라인 A→B 대기 후 B 성공 시 대체된 A blob 제거 ----------
            mock.offline_all = True
            set_expense_month_open(page7, "E003")
            save_expense_receipt(page7, "E003", r1)
            aOff19 = wait_until(lambda: page7.evaluate("window.__bp.readOutbox().find(x => x.action === 'receipts.upload')"), 5)
            wait_inflight_done(page7, 4)
            opA19 = aOff19["opId"] if aOff19 else ""
            set_expense_month_open(page7, "E003")
            save_expense_receipt(page7, "E003", r2)
            bOff19 = wait_until(lambda: page7.evaluate("(opA) => window.__bp.readOutbox().find(x => x.action === 'receipts.upload' && x.opId !== opA)", opA19), 5)
            wait_inflight_done(page7, 4)
            opB19 = bOff19["opId"] if bOff19 else ""
            blobsOff = page7.evaluate("""async (ops) => { const o = {}; for (const op of ops) { const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E003', op)); o[op] = b ? b.size : 0; } return o; }""", [opA19, opB19])
            chk.ok("19g 오프라인 A→B 교체 대기: B가 A opId 사슬·대체 이미지 키 보존, 두 이미지 blob 공존",
                   bool(bOff19) and opB19 != opA19 and opA19 in (bOff19.get("predecessorOpIds") or [])
                   and len(bOff19.get("supersededImageKeys") or []) >= 1 and blobsOff.get(opA19, 0) > 0 and blobsOff.get(opB19, 0) > 0
                   and bOff19["payload"].get("baseFileId") == e3_3,
                   (bOff19 and {k: bOff19.get(k) for k in ("opId", "predecessorOpIds", "supersededImageKeys")}, blobsOff))
            mock.offline_all = False
            open_tab(page7, "settings")
            page7.evaluate("document.querySelector('details.acc-outbox').open = true"); page7.wait_for_timeout(120)
            page7.click('[data-action="retry-outbox"][data-id="%s"]' % bOff19["id"])
            wait_until(lambda: page7.evaluate("window.__bp.readOutbox().length === 0 && window.__bp.bgState.inflight === 0"), 6)
            wait_inflight_done(page7, 4)
            e3_4 = mock.expense_rows["E003"]["receipt_id"]
            blobsOffAfter = page7.evaluate("""async (ops) => { const o = {}; for (const op of ops) { const b = await window.__bp.idb.get(window.__bp.pendingReceiptImageKey('E003', op)); o[op] = b ? b.size : 0; } return o; }""", [opA19, opB19])
            chk.ok("19h B 성공 뒤 대체된 A blob 포함 orphan pending blob 0·서버 파일 F4 확정",
                   e3_4 != e3_3 and mock.files[e3_4]["trashed"] is False and mock.files[e3_3]["trashed"] is True
                   and blobsOffAfter.get(opA19, 0) == 0 and blobsOffAfter.get(opB19, 0) == 0
                   and page7.evaluate("window.__bp.readOutbox().length") == 0, (e3_4, blobsOffAfter))
            ctx7.close()

            # =========================================================
            # 회귀: 화면 넘침·페이지 오류
            # =========================================================
            overflow_ok = True
            for tab in ["home", "members", "dues", "expense", "settings"]:
                open_tab(page, tab)
                for sc in ["1.0", "1.3"]:
                    page.evaluate("(sc) => { document.documentElement.style.zoom = sc; }", sc)
                    page.wait_for_timeout(60)
                    ov = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
                    if ov > 1:
                        overflow_ok = False
            page.evaluate("document.documentElement.style.zoom = '1.0'")
            chk.ok("회귀: 100~130% 배율에서 전 탭 가로 넘침 없음", overflow_ok)

            browser.close()
    finally:
        mock_server.shutdown()
        app_server.shutdown()
        shutil.rmtree(tmpdir, ignore_errors=True)

    chk.ok("페이지 오류 없음", not errors, errors)
    failed = chk.failed()
    print("\n%d/%d passed" % (len(chk.results) - len(failed), len(chk.results)))
    if failed:
        print("실패:", ", ".join(r[0] for r in failed))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
