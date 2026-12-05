"""Dependency-free local HTTP entry point for the trading dashboard."""

import argparse
import json
import webbrowser
from datetime import date, datetime
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Timer

from engine import Config, run_backtest
from market import CsvMarketSource, ReplayMarketSource, symbol_from_name

ROOT = Path(__file__).resolve().parent
SAMPLE = ROOT / "8253.T-20261204-1m.csv"
MAX_REQUEST = 12 * 1024 * 1024
ASSETS = {
    "/": ("index.html", "text/html"),
    "/style.css": ("style.css", "text/css"),
    "/dashboard.js": ("dashboard.js", "text/javascript"),
    "/chart.js": ("chart.js", "text/javascript"),
}


def encode_value(value):
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, datetime):
        return value.isoformat(timespec="minutes")
    raise TypeError(f"Unsupported JSON type: {type(value).__name__}")


class DashboardHandler(BaseHTTPRequestHandler):
    def send_content(self, status, body, mime):
        self.send_response(status)
        self.send_header("Content-Type", f"{mime}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, value):
        data = json.dumps(value, ensure_ascii=False, default=encode_value).encode("utf-8")
        self.send_content(status, data, "application/json")

    def do_GET(self):
        if self.path == "/api/sample":
            if not SAMPLE.is_file():
                self.send_json(404, {"error": "示例文件不存在，请手动选择 CSV。"})
                return
            self.send_json(200, {"filename": SAMPLE.name, "content": SAMPLE.read_text(encoding="utf-8-sig")})
            return
        asset = ASSETS.get(self.path)
        if asset:
            name, mime = asset
            self.send_content(200, (ROOT / "web" / name).read_bytes(), mime)
        else:
            self.send_json(404, {"error": "页面不存在。"})

    def read_payload(self):
        if self.headers.get_content_type() != "application/json":
            raise ValueError("请求必须使用 JSON 格式。")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 0 < length <= MAX_REQUEST:
            raise ValueError("请求为空或超过 12 MB。")
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeError, json.JSONDecodeError) as exc:
            raise ValueError("请求内容不是有效的 UTF-8 JSON。") from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("content"), str):
            raise ValueError("请选择 CSV 数据文件。")
        return payload

    def do_POST(self):
        if self.path not in {"/api/inspect", "/api/backtest"}:
            self.send_json(404, {"error": "接口不存在。"})
            return
        try:
            payload = self.read_payload()
            source = CsvMarketSource(payload["content"])
            filename = payload.get("filename", "")
            symbol = symbol_from_name(filename if isinstance(filename, str) else "")
            if self.path == "/api/inspect":
                result = {"symbol": symbol, **source.summary()}
            else:
                try:
                    day = date.fromisoformat(payload.get("date", ""))
                except (TypeError, ValueError) as exc:
                    raise ValueError("请选择有效的交易日。") from exc
                config = Config.parse(payload.get("config", {}))
                if payload.get("mode") == "replay":
                    source = ReplayMarketSource(event.bar for event in source.events(symbol, day))
                result = run_backtest(source, symbol, day, config)
        except (ValueError, OverflowError) as exc:
            self.send_json(400, {"error": str(exc)})
            return
        self.send_json(200, result)


def main():
    parser = argparse.ArgumentParser(description="启动本地日股模拟交易台")
    parser.add_argument("--port", type=int, default=8040, help="本地端口，默认 8040")
    parser.add_argument("--open", action="store_true", help="启动后打开默认浏览器")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), DashboardHandler) as server:
        url = f"http://127.0.0.1:{server.server_port}/"
        print(f"Trading simulator: {url}  (Ctrl+C to stop)", flush=True)
        if args.open:
            opener = Timer(0.2, webbrowser.open, args=(url,))
            opener.daemon = True
            opener.start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
