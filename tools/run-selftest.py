#!/usr/bin/env python3
"""
블루포켓 자체 점검 실행기.
  python3 tools/run-selftest.py
- 로컬 HTTP 서버로 저장소를 올리고 playwright(chromium)로 tools/selftest.html을 연다.
- 결과를 출력하고, 생성된 XLSX를 /tmp/bluepocket-selftest.xlsx로 저장한다(openpyxl로 별도 대조 가능).
"""
import base64
import functools
import http.server
import pathlib
import socket
import threading

ROOT = pathlib.Path(__file__).resolve().parent.parent


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def main():
    from playwright.sync_api import sync_playwright

    port = free_port()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.log_message = lambda *a, **k: None
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 844})
            page.goto(f"http://127.0.0.1:{port}/tools/selftest.html")
            page.wait_for_function("window.__done === true", timeout=30000)
            results = page.evaluate("window.__results")
            text = page.inner_text("#out")
            print(text)
            print(page.inner_text("#summary"))
            b64 = page.evaluate("window.__xlsxBase64")
            out = ROOT / "tools" / ".out"
            out.mkdir(exist_ok=True)
            (out / "bluepocket-selftest.xlsx").write_bytes(base64.b64decode(b64))
            print("saved tools/.out/bluepocket-selftest.xlsx")
            browser.close()
    finally:
        httpd.shutdown()

    failed = [r for r in results if not r["ok"]]
    if failed:
        print("\n실패:", ", ".join(r["name"] for r in failed))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
