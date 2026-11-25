#!/usr/bin/env bash
# 重建桌面上的「Herdr 管理.app」（雙擊開復原視窗，已開著就不重開）
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HOME/Desktop/Herdr 管理.app"
rm -rf "$APP"
osacompile -o "$APP" "$HERE/launcher.applescript"
cp "$HERE/icon.icns" "$APP/Contents/Resources/applet.icns"
rm -f "$APP/Contents/Resources/Assets.car"   # 不刪的話 macOS 會用預設的腳本圖示
touch "$APP"
echo "已建立 $APP"
