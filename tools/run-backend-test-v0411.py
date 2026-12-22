#!/usr/bin/env python3
"""블루포켓 v0.4.11 backend/Code.gs 격리 테스트 실행기(모의 Apps Script)."""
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
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 900, "height": 900})
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"http://127.0.0.1:{port}/tools/backend-test-v0411.html")
            page.wait_for_function("window.__done === true", timeout=30000)
            results = page.evaluate("window.__results")
            print(page.inner_text("#out"))
            print(page.inner_text("#summary"))
            browser.close()
    finally:
        httpd.shutdown()
    failed = [r for r in results if not r["ok"]]
    if failed or errors:
        print("\n실패:", ", ".join(r["name"] for r in failed))
        if errors:
            print("페이지 오류:", errors)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
