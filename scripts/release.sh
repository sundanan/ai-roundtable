#!/bin/bash
# AI 圆桌 · 发布辅助（P2，2026-11-26 审计建议11）
#
# 1) 子命令 manifest：对给定安装包生成 SHA256 清单（SHA256SUMS.txt），
#    云盘/GitHub/设置内版本号四方对同一版时以清单为准；
# 2) 子命令 clean：交互式清理 dist/ 旧版本产物——只保留每个类型最新版本，
#    删除前列出待删文件并要求确认，绝不自动删。
#
# 用法：
#   bash scripts/release.sh manifest dist/AI圆桌-1.4.11-win-x64-绿色版.zip ...
#   bash scripts/release.sh clean
set -euo pipefail
cd "$(dirname "$0")/.."

CMD="${1:-}"
case "$CMD" in
  manifest)
    shift
    [ "$#" -ge 1 ] || { echo "用法：bash scripts/release.sh manifest <文件...>"; exit 1; }
    OUT="dist/SHA256SUMS.txt"
    : > "$OUT"
    for f in "$@"; do
      [ -f "$f" ] || { echo "不存在：$f"; exit 1; }
      sha256sum "$f" >> "$OUT"
    done
    echo "已生成 $OUT："
    cat "$OUT"
    ;;
  clean)
    CURRENT="$(node -p "require('./package.json').version")"
    echo "当前版本：$CURRENT。dist/ 现有产物："
    du -sh dist/* 2>/dev/null | sort -h || true
    echo ""
    echo "建议保留：当前版本的 deb / Windows 绿色版 / macOS 包与 win-unpacked、macos-build（可复用）。"
    read -r -p "输入要删除的文件/目录（空格分隔，或回车取消）：" ANSWER
    [ -z "$ANSWER" ] && { echo "已取消"; exit 0; }
    for item in $ANSWER; do
      case "$item" in
        dist/*) ;;
        *) echo "跳过非 dist/ 路径：$item"; continue ;;
      esac
      rm -rf "$item"
      echo "已删除 $item"
    done
    ;;
  *)
    grep '^#' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
