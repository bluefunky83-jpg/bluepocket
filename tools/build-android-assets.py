#!/usr/bin/env python3
"""
Android WebView 내장용 단일 index.html 빌드.
  python3 tools/build-android-assets.py --out ../bluepocket-android/app/src/main/assets/index.html
- CSS와 ES 모듈(js/*.js)을 하나의 HTML 안으로 넣는다(file:// 에서도 모듈 CORS 없이 동작).
- 원본 소스는 바꾸지 않는다.
"""
import argparse
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent.parent

MODULES = [
    "boot.js", "treasurer-app.js", "store.js", "data.sample.js", "bank-alert.js",
    "receipt-ocr.js", "api.js", "sync.js", "zip.js", "treasurer-backup.js",
    # 기존 전체 메뉴 모드로 전환했을 때도 내장 화면에서 동작하도록 함께 넣는다.
    "app.js", "xlsx.js", "drive.js", "backup.js", "handover.js", "push.js", "view-model.js",
]

IMPORT_RE = re.compile(r"import\s+([\s\S]*?)\s+from\s+['\"](\./[^'\"]+)['\"];?")
DYN_RE = re.compile(r"import\(\s*['\"](\./[^'\"]+)['\"]\s*\)")
EXPORT_RE = re.compile(r"^export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)", re.M)


def base_name(p):
    return pathlib.PurePosixPath(p).name


def transform_module(src):
    exports = []

    def on_export(m):
        exports.append(m.group(2))
        return f"{m.group(1)} {m.group(2)}"
    src = EXPORT_RE.sub(on_export, src)

    def on_import(m):
        binding = m.group(1).strip()
        target = base_name(m.group(2))
        return f"const {binding} = __require('{target}');"
    src = IMPORT_RE.sub(on_import, src)

    def on_dyn(m):
        target = base_name(m.group(1))
        return f"Promise.resolve().then(function(){{ return __require('{target}'); }})"
    src = DYN_RE.sub(on_dyn, src)

    tail = "".join(f"\n__exports.{name} = {name};" for name in exports)
    return src + tail


def build(out_path):
    parts = []
    for mod in MODULES:
        path = ROOT / "js" / mod
        if not path.exists():
            raise SystemExit(f"missing module: {path}")
        code = transform_module(path.read_text(encoding="utf-8"))
        parts.append(f"__mods['{mod}'] = function(__exports, __require) {{\n{code}\n}};")

    bundle = """
(function(){
  var __mods = {};
  var __cache = {};
  function __require(name) {
    if (__cache[name]) return __cache[name];
    var mod = __mods[name];
    if (!mod) throw new Error('Missing bundled module: ' + name);
    var exports = {};
    __cache[name] = exports;
    mod(exports, __require);
    return exports;
  }
""" + "\n".join(parts) + """
  __require('boot.js');
})();
"""
    css = (ROOT / "css" / "style.css").read_text(encoding="utf-8")
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    html = html.replace('  <link rel="stylesheet" href="css/style.css">', f"  <style>\n{css}\n  </style>")
    html = html.replace('  <script type="module" src="js/boot.js"></script>',
                        "  <script>\n" + bundle.replace("</script", "<\\/script") + "\n  </script>")
    html = html.replace('<link rel="manifest" href="manifest.webmanifest">', '')
    out = pathlib.Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    build(args.out)
