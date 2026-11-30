# /// script
# requires-python = ">=3.10"
# dependencies = ["pywebview>=5"]
# ///
"""復原 Herdr 環境的桌面視窗（pywebview）。

一個群組一張卡：總管的狀態、記憶體、[復原]／[強制重啟]，加上它底下的 topic pane
（Agents 群組是專案 Agent，其他群組是角色 pane），每個都能單獨重啟。
實際動作一律交給同資料夾的 menu.sh（`menu.sh run <動作> <對象>`），這支只負責畫面。

執行：uv run --script tools/herdr-restore/gui.py [--dry-run]
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import webview

HERE = Path(__file__).resolve().parent
MENU = HERE / "menu.sh"
HOME = Path.home()
MASTERS_FILE = Path(os.environ.get("HERDR_MASTERS_FILE", HOME / ".claude/channels/masters.json"))
REGISTRY = Path(os.environ.get("HERDR_MASTER_REGISTRY", HOME / ".claude/channels/masters"))
BINDINGS = HOME / ".claude/channels/telegram/topic-bindings.json"
CLOSED_FILE = Path(os.environ.get("HERDR_CLOSED_FILE", HOME / ".claude/channels/herdr-closed.json"))
AUTO_CONFIG = Path(os.environ.get("AUTO_SLEEP_CONFIG", HOME / ".claude/channels/auto-sleep.json"))
AUTO_STATE = Path(os.environ.get("AUTO_SLEEP_STATE", HOME / ".claude/channels/auto-sleep-state.json"))
AUTO_PID = HOME / ".claude/channels/auto-sleep.pid"
AUTO_MODES = ("observe", "on", "off")
DRY_RUN = "--dry-run" in sys.argv
ENV = dict(os.environ, PATH=f"{HOME}/.local/bin:{HOME}/.bun/bin:/opt/homebrew/bin:/usr/local/bin:" + os.environ.get("PATH", ""))


def sh(*args: str, timeout: float = 20) -> str:
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=ENV).stdout
    except Exception:
        return ""


def herdr_json(*args: str) -> dict:
    try:
        return json.loads(sh("herdr", *args) or "{}")
    except json.JSONDecodeError:
        return {}


def read_json(p: Path, default):
    try:
        return json.loads(p.read_text())
    except Exception:
        return default


def bot_alive(state_dir: str) -> bool:
    try:
        pid = Path(state_dir, "bot.pid").read_text().strip()
    except OSError:
        return False
    return bool(pid) and "server.ts" in sh("ps", "-o", "args=", "-p", pid)


# ---------- 記憶體 ----------

def process_tree() -> dict[str, list[str]]:
    kids: dict[str, list[str]] = {}
    for line in sh("ps", "-axo", "pid=,ppid=").splitlines():
        parts = line.split()
        if len(parts) == 2:
            kids.setdefault(parts[1], []).append(parts[0])
    return kids


def descendants(pid: str, kids: dict[str, list[str]]) -> list[str]:
    out, stack = [], [pid]
    while stack:
        p = stack.pop()
        out.append(p)
        stack.extend(kids.get(p, []))
    return out


FP_RE = re.compile(r"^.+ \[(\d+)\]: .*Footprint: ([\d.]+) (KB|MB|GB)", re.M)


def footprints(pids: list[str]) -> dict[str, float]:
    """一次量多個程序的 footprint（含壓縮與 swap，跟活動監視器一致），回傳 MB。"""
    out: dict[str, float] = {}
    for i in range(0, len(pids), 120):
        text = sh("footprint", *pids[i:i + 120], timeout=60)
        for pid, v, unit in FP_RE.findall(text):
            out[pid] = float(v) * {"KB": 1 / 1024, "MB": 1, "GB": 1024}[unit]
    return out


def pane_root_pid(pane: str) -> str | None:
    info = herdr_json("pane", "process-info", "--pane", pane).get("result", {}).get("process_info", {})
    fg, shell = info.get("foreground_process_group_id"), info.get("shell_pid")
    return str(fg) if fg and fg != shell else None


# ---------- 狀態 ----------

def master_pane(name: str, agents: list[dict]) -> str | None:
    reg = read_json(REGISTRY / f"{name}.json", {})
    sid, reg_pane = reg.get("session_id"), reg.get("pane_id")
    panes = [a["pane_id"] for a in agents if sid and a.get("agent_session", {}).get("value") == sid]
    if reg_pane in panes:
        return reg_pane
    if panes:
        return panes[0]
    if reg_pane and any(a["pane_id"] == reg_pane for a in agents):
        return reg_pane
    return None


# ---------- 自動休眠（tools/auto-sleep） ----------

def write_json(p: Path, data) -> None:
    tmp = p.with_name(f"{p.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(p)


def auto_config() -> dict:
    raw = read_json(AUTO_CONFIG, {})
    mode = raw.get("mode") or ("on" if raw.get("enabled") else "observe")
    return {"mode": mode if mode in AUTO_MODES else "observe", "idleMinutes": raw.get("idleMinutes", 30),
            "neverSleep": list(raw.get("neverSleep") or [])}


def save_auto_config(cfg: dict) -> None:
    raw = read_json(AUTO_CONFIG, {})
    raw.pop("enabled", None)
    raw.update(cfg)
    write_json(AUTO_CONFIG, raw)


def sweeper_alive() -> bool:
    try:
        pid = int(AUTO_PID.read_text().strip())
        os.kill(pid, 0)
        return True
    except (OSError, ValueError):
        return False


def annotate_auto(groups: list[dict], closed: dict) -> dict:
    """每個 topic pane 補上閒置分鐘、剩幾分鐘休眠、是否在白名單；休眠中的補上自動／手動與時間。"""
    import time
    from datetime import datetime
    cfg = auto_config()
    state = read_json(AUTO_STATE, {})
    now = time.time()
    for g in groups:
        for it in g["items"]:
            key = f"{g['name']}:{it['label']}"
            it["key"] = key
            it["never"] = key in cfg["neverSleep"]
            if it.get("closed"):
                rec = closed.get(it["target"], {})
                it["auto"] = bool(rec.get("auto"))
                try:
                    it["since"] = datetime.fromisoformat(rec["closed_at"]).astimezone().strftime("%m/%d %H:%M")
                except (KeyError, ValueError):
                    it["since"] = ""
                continue
            st = state.get(key) or {}
            it["eligible"] = key in state or it["never"]  # 自動休眠管得到的 pane（雜項 tab 不在 state 裡）
            start = st.get("idle_from") or st.get("idle_since")
            if it.get("pane") and st.get("pane") == it["pane"] and start:
                idle = max(0, int((now - start) // 60))
                it["idle_min"] = idle
                it["left_min"] = max(0, int(cfg["idleMinutes"]) - idle)
    return {**cfg, "alive": sweeper_alive()}


def collect(with_memory: bool) -> dict:
    masters = read_json(MASTERS_FILE, {}).get("masters", [])
    agents = herdr_json("agent", "list").get("result", {}).get("agents", [])
    by_pane = {a["pane_id"]: a for a in agents}
    workspaces = {w.get("label"): w.get("workspace_id") for w in herdr_json("workspace", "list").get("result", {}).get("workspaces", [])}
    herdr_up = bool(agents or workspaces)

    closed = read_json(CLOSED_FILE, {})
    groups: list[dict] = []
    for m in masters:
        name = m["name"]
        mpane = master_pane(name, agents)
        g = {
            "name": name, "workspace": m.get("workspace", ""), "bot": m.get("bot", ""),
            "online": bot_alive(m.get("stateDir", "")), "pane": mpane,
            "status": by_pane.get(mpane, {}).get("agent_status") if mpane else None,
            "items": [], "kind": "topic" if m.get("default") else "role", "closed": f"master:{name}" in closed,
        }
        if m.get("default"):
            # Agents 群組：綁定 topic 的專案 Agent
            for chat in read_json(BINDINGS, {}).get("chats", {}).values():
                for topic, b in chat.items():
                    pane = b.get("pane")
                    a = by_pane.get(pane)
                    if not a and f"{name}:{topic}" in closed:
                        continue  # 休眠紀錄另外列
                    g["items"].append({"label": topic, "target": topic, "pane": pane if a else None,
                                       "agent": (a or {}).get("name", ""), "status": (a or {}).get("agent_status", "已不在"),
                                       "delete": pane if a else f"topic:{name}:{topic}"})
        else:
            ws = workspaces.get(m.get("workspace"))
            if ws:
                tabs = {t["tab_id"]: t.get("label", "?") for t in herdr_json("tab", "list", "--workspace", ws).get("result", {}).get("tabs", [])}
                for a in agents:
                    if a.get("workspace_id") == ws and a["pane_id"] != mpane and a.get("agent") == "claude":
                        g["items"].append({"label": tabs.get(a.get("tab_id"), "?"), "target": a["pane_id"], "pane": a["pane_id"],
                                           "agent": a.get("name", ""), "status": a.get("agent_status", "?"), "delete": a["pane_id"]})
        for key, rec in closed.items():
            if rec.get("master") == name and rec.get("kind") != "master":
                g["items"].append({"label": rec.get("topic", key), "target": key, "pane": None, "closed": True,
                                   "agent": rec.get("agent", ""), "status": "休眠中", "delete": key})
        groups.append(g)

    auto = annotate_auto(groups, closed)
    total = None
    if with_memory and herdr_up:
        panes = [p for g in groups for p in [g["pane"]] + [i["pane"] for i in g["items"]] if p]
        with ThreadPoolExecutor(8) as ex:
            roots = dict(zip(panes, ex.map(pane_root_pid, panes)))
        kids = process_tree()
        trees = {p: descendants(r, kids) for p, r in roots.items() if r}
        fp = footprints(sorted({pid for t in trees.values() for pid in t}))
        mem = {p: round(sum(fp.get(pid, 0) for pid in t)) for p, t in trees.items()}
        for g in groups:
            g["mem"] = mem.get(g["pane"]) if g["pane"] else None
            for i in g["items"]:
                i["mem"] = mem.get(i["pane"]) if i["pane"] else None
            g["total"] = (g["mem"] or 0) + sum(i["mem"] or 0 for i in g["items"])
        total = sum(g["total"] for g in groups)
    return {"groups": groups, "herdr_up": herdr_up, "total_mem": total, "dry_run": DRY_RUN, "auto": auto}


# ---------- 給網頁呼叫的 API ----------

class Api:
    def __init__(self) -> None:
        self.window: webview.Window | None = None
        self.busy = threading.Lock()

    def state(self, with_memory: bool = True) -> dict:
        return collect(with_memory)

    def set_auto(self, mode: str | None = None, minutes: int | None = None) -> dict:
        """切換自動休眠模式（observe／on／off）或閒置門檻；常駐程式下一輪（60 秒內）生效。"""
        cfg = auto_config()
        if mode in AUTO_MODES:
            cfg["mode"] = mode
        if minutes is not None:
            cfg["idleMinutes"] = max(5, min(24 * 60, int(minutes)))
        if not DRY_RUN:
            save_auto_config({"mode": cfg["mode"], "idleMinutes": cfg["idleMinutes"]})
        return cfg

    def toggle_never(self, key: str) -> bool:
        """把「總管:topic」加進／移出永不休眠白名單，回傳現在是否在白名單裡。"""
        cfg = auto_config()
        never = cfg["neverSleep"]
        on = key not in never
        never = never + [key] if on else [k for k in never if k != key]
        if not DRY_RUN:
            save_auto_config({"neverSleep": never})
        return on

    def run(self, action: str, target: str = "") -> bool:
        """在背景跑 menu.sh run <動作> <對象>，輸出逐行推到網頁。同時只跑一件。"""
        if not self.busy.acquire(blocking=False):
            return False
        threading.Thread(target=self._run, args=(action, target), daemon=True).start()
        return True

    def _push(self, fn: str, *args) -> None:
        if self.window:
            self.window.evaluate_js(f"{fn}({','.join(json.dumps(a) for a in args)})")

    def _run(self, action: str, target: str) -> None:
        cmd = [str(MENU)] + (["--dry-run"] if DRY_RUN else []) + ["run", action] + ([target] if target else [])
        self._push("logLine", f"$ menu.sh {' '.join(cmd[1:])}")
        code = -1
        try:
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=ENV, bufsize=1)
            for line in p.stdout:  # type: ignore[union-attr]
                self._push("logLine", line.rstrip("\n"))
            code = p.wait()
        except Exception as e:  # noqa: BLE001
            self._push("logLine", f"❌ 執行失敗：{e}")
        finally:
            self.busy.release()
            self._push("runDone", code)


def set_dock_icon() -> None:
    """Dock 上預設是 Python 的空白圖示，換成這支工具的圖示（只在 macOS）。
    要等 pywebview 把 NSApplication 跑起來後、在主執行緒上設，否則會被蓋掉。"""
    try:
        from AppKit import NSApplication, NSImage
        from PyObjCTools import AppHelper

        def apply() -> None:
            img = NSImage.alloc().initWithContentsOfFile_(str(HERE / "icon" / "icon.png"))
            if img:
                NSApplication.sharedApplication().setApplicationIconImage_(img)

        AppHelper.callAfter(apply)
    except Exception:
        pass


def main() -> None:
    api = Api()
    html = (HERE / "gui.html").read_text()
    api.window = webview.create_window("復原 Herdr 環境" + ("（空跑）" if DRY_RUN else ""), html=html, js_api=api,
                                       width=1180, height=820, min_size=(720, 520))
    webview.start(set_dock_icon)


if __name__ == "__main__":
    main()
