-- 開「復原 Herdr 環境」視窗（pywebview）。已經開著就不再開第二個。
set guiPath to (POSIX path of (path to home folder)) & "Desktop/Projects/Agents/tools/herdr-restore/gui.py"
try
	do shell script "pgrep -f 'herdr-restore/[g]ui.py' >/dev/null"
	display notification "視窗已經開著了" with title "Herdr 管理"
on error
	do shell script "export PATH=$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH; nohup uv run --script " & quoted form of guiPath & " </dev/null >/dev/null 2>&1 &"
end try
