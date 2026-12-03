#!/usr/bin/env python3
"""
배포된 블루포켓이 실제로 서빙되는지 확인한다(GitHub Pages가 켜진 뒤 1회 실행).
  python3 tools/verify-live.py [base-url]
기본값: https://bluefunky83-jpg.github.io/bluepocket/
"""
import sys
import urllib.request
import urllib.error

FILES = [
    ("index.html", ["블루포켓", "검수용 미리보기", "manifest.webmanifest"]),
    ("js/app.js", ["createStore", "resizeForReceipt", "buildLedgerWorkbook"]),
    ("js/store.js", ["assertTreasurer", "duesSummary"]),
    ("js/xlsx.js", ["buildLedgerWorkbook"]),
    ("js/drive.js", ["listFolder"]),
    ("css/style.css", ["--bg", "data-theme"]),
    ("manifest.webmanifest", ["short_name", "icons"]),
    ("sw.js", ["bluepocket"]),
    ("icons/icon-192.png", []),
    ("version.json", ["v0.1.0"]),
]


def main():
    base = (sys.argv[1] if len(sys.argv) > 1 else "https://bluefunky83-jpg.github.io/bluepocket/").rstrip("/") + "/"
    failures = 0
    for path, needles in FILES:
        url = base + path
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "bluepocket-verify/1.0"})
            with urllib.request.urlopen(req, timeout=30) as res:
                body = res.read()
                code = res.status
            text = body.decode("utf-8", "replace")
            missing = [n for n in needles if n not in text]
            status = "OK " if code == 200 and not missing else "BAD"
            if status == "BAD":
                failures += 1
            print(f"{status} {code} {len(body):>8}B  {path}" + (f"  누락: {missing}" if missing else ""))
        except urllib.error.HTTPError as e:
            failures += 1
            print(f"BAD {e.code}         {path}  ({e.reason})")
        except Exception as e:  # noqa: BLE001
            failures += 1
            print(f"BAD ---         {path}  ({e})")
    print("\n결과:", "정상" if failures == 0 else f"실패 {failures}건")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
