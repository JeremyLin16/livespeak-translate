#!/bin/bash
# 讲道实时翻译 · 在这台 Mac 上打开「字幕浮窗」
# （半透明、永远在最上层、能浮在全屏放映的 PPT / Keynote 上面；服务器在另一台电脑上时用）
# 4.11 起同一个程序还能打开「全屏字幕」：整块屏幕显示字幕，给两侧专门放字幕的大屏用（不挡 PPT）
#
# 用法：打开「终端」（⌘ + 空格，输入"终端"，回车），粘贴下面这一行，回车：
#   curl -fsSL __SERVER__/overlay/mac | bash
#
# 不用安装 Node.js，也不用把程序文件夹复制过来。它会：
#   1. 第一次：从 Electron 的官方发布页（GitHub）下载浮窗用的程序外壳（约 100MB，核对校验码），
#      放在 ~/Library/Application Support/livespeak-overlay-app 里，以后不用再下载
#   2. 从服务器 __SERVER__ 取浮窗程序的几个小文件（每次都取最新的）
#   3. 在桌面上放「字幕浮窗」和「两侧字幕（全屏）」，以后双击就能打开
#      （每次打开时，服务器开着的话先取最新的浮窗程序文件：服务器升级了这里也跟着升级，不用再运行这一行）
#   4. 打开浮窗，连上服务器 __SERVER__
# 服务器那台电脑换了地址：在浮窗里改，或者在新地址的大屏网页上点「浮窗」，按那里的说明再运行一次。
#
# （整个脚本放在 main 里，最后一行才运行：下载到一半断了的话什么都不会做）

main() {
  SERVER='__SERVER__'
  BASE="$HOME/Library/Application Support/livespeak-overlay-app"
  MIRROR="${ELECTRON_MIRROR:-https://github.com/electron/electron/releases/download/}"
  MIRROR="${MIRROR%/}/"

  if [ "$(uname -s)" != "Darwin" ]; then
    fail "这个命令只能在 Mac 上用。Windows 电脑：把整个程序文件夹复制过去，双击「字幕浮窗.bat」。"
    return 1
  fi

  # 1. 这台 Mac 能用哪个版本的 Electron（新版不支持旧的 macOS）
  OSV="$(sw_vers -productVersion 2>/dev/null)"
  MAJOR="${OSV%%.*}"
  REST="${OSV#*.}"
  MINOR="${REST%%.*}"
  [ "$REST" = "$OSV" ] && MINOR=0
  case "$MAJOR" in '' | *[!0-9]*) MAJOR=0 ;; esac
  case "$MINOR" in '' | *[!0-9]*) MINOR=0 ;; esac
  OSNUM=$((MAJOR * 100 + MINOR))
  EV=""
  __SELECT__
  if [ -z "$EV" ]; then
    fail "这台 Mac 的系统太旧（macOS ${OSV}），字幕浮窗至少要 macOS 10.13。请用大屏网页（按 F 全屏）。"
    return 1
  fi
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then ARCH=arm64; else ARCH=x64; fi
  EDIR="$BASE/electron-v$EV-darwin-$ARCH"
  APP="$EDIR/Electron.app"
  if ! mkdir -p "$BASE/app"; then
    fail "建不了文件夹：$BASE"
    return 1
  fi

  # 2. 第一次：下载 Electron
  if [ ! -x "$APP/Contents/MacOS/Electron" ]; then
    ZIP="electron-v$EV-darwin-$ARCH.zip"
    say "第一次使用：下载字幕浮窗程序（Electron ${EV}，约 100MB，只需要这一次）…"
    if ! SUMS="$(curl -fsSL --retry 2 "${MIRROR}v$EV/SHASUMS256.txt")"; then
      fail "下载失败：这台 Mac 要能上网（GitHub）。请再运行一次"
      return 1
    fi
    WANT="$(printf '%s\n' "$SUMS" | awk -v z="$ZIP" '{ f = $2; sub(/^\*/, "", f); if (f == z) print $1 }')"
    if [ -z "$WANT" ]; then
      fail "没有找到 $ZIP 的校验码"
      return 1
    fi
    if ! curl -fL --retry 2 --progress-bar -o "$BASE/$ZIP.part" "${MIRROR}v$EV/$ZIP"; then
      rm -f "$BASE/$ZIP.part"
      fail "下载失败：这台 Mac 要能上网（GitHub）。请再运行一次"
      return 1
    fi
    GOT="$(shasum -a 256 "$BASE/$ZIP.part" | awk '{ print $1 }')"
    if [ "$GOT" != "$WANT" ]; then
      rm -f "$BASE/$ZIP.part"
      fail "下载的文件不完整（校验码不对）。请再运行一次"
      return 1
    fi
    say "  解压中…"
    rm -rf "$EDIR.tmp"
    if ! ditto -x -k "$BASE/$ZIP.part" "$EDIR.tmp"; then
      rm -rf "$EDIR.tmp"
      rm -f "$BASE/$ZIP.part"
      fail "解压失败。请再运行一次"
      return 1
    fi
    rm -rf "$EDIR"
    mv "$EDIR.tmp" "$EDIR"
    rm -f "$BASE/$ZIP.part"
    xattr -dr com.apple.quarantine "$APP" 2>/dev/null
    if [ ! -x "$APP/Contents/MacOS/Electron" ]; then
      fail "解压出来的程序不完整。请再运行一次"
      return 1
    fi
    say "  好了。"
  fi

  # 3. 浮窗程序的几个小文件：从服务器取最新的（取不到时用上次的）
  for f in __FILES__; do
    if curl -fsS --max-time 15 -o "$BASE/app/$f.new" "$SERVER/overlay-app/$f"; then
      mv "$BASE/app/$f.new" "$BASE/app/$f"
    else
      rm -f "$BASE/app/$f.new"
      if [ ! -f "$BASE/app/$f" ]; then
        fail "连不上服务器 ${SERVER}（服务器那台电脑上要先运行 npm start）"
        return 1
      fi
    fi
  done

  # 以后打开用的小脚本（加 --full 打开全屏字幕）：服务器开着的话先取最新的浮窗程序文件（2 秒没回应就跳过，用上次的），再打开
  {
    printf '#!/bin/bash\n'
    printf '# 打开字幕浮窗（加 --full：全屏字幕，给两侧的大屏用）。服务器地址记在浮窗里；连不上的时候浮窗里可以改\n'
    printf 'BASE=%q\nSERVER=%q\nAPP=%q\n' "$BASE" "$SERVER" "$APP"
    cat <<'EOS'
if curl -fsS --max-time 2 -o /dev/null "$SERVER/api/status" 2>/dev/null; then
  for f in __FILES__; do
    if curl -fsS --max-time 8 -o "$BASE/app/$f.new" "$SERVER/overlay-app/$f" 2>/dev/null; then
      mv "$BASE/app/$f.new" "$BASE/app/$f"
    else
      rm -f "$BASE/app/$f.new"
    fi
  done
fi
open -n "$APP" --args "$BASE/app" "$@"
EOS
  } >"$BASE/open-overlay.sh"
  chmod +x "$BASE/open-overlay.sh"
  # 桌面上的两个图标：「字幕浮窗」「两侧字幕（全屏）」（双击就能打开）
  LAUNCHER="桌面上的「字幕浮窗」"
  if ! make_launcher "字幕浮窗" ""; then
    LAUNCHER=""
  fi
  FULL_LAUNCHER="桌面上的「两侧字幕（全屏）」"
  if ! make_launcher "两侧字幕（全屏）" "--full"; then
    FULL_LAUNCHER=""
  fi

  # 4. 打开浮窗（已经开着的话：拿到前面，换成这个服务器）
  if ! open -n "$APP" --args "$BASE/app" --server="$SERVER"; then
    fail "打不开字幕浮窗"
    return 1
  fi
  say ""
  say "✔ 字幕浮窗已经打开（在主屏幕的下方）。按住字幕可以拖到投影的屏幕上，拖边缘改大小；"
  say "  鼠标移上去可以调透明度、字号。位置、大小都会记住。"
  if [ -n "$LAUNCHER" ]; then
    say "  以后双击${LAUNCHER}就能打开。"
  else
    say "  以后再打开：在终端里再运行一次刚才那一行。"
  fi
  if [ -n "$FULL_LAUNCHER" ]; then
    say "✔ 两侧的大屏整屏显示字幕（不用小窗、不挡 PPT）：双击${FULL_LAUNCHER}，"
    say "  会放在第二个屏幕上（接到矩阵、分到左右两块大屏的那一路）；放错了屏幕，鼠标移上去点「换屏幕」。"
  fi
  say "  这个终端窗口可以关掉了。"
}

# 在桌面上放一个双击就能打开的图标：$1 = 名字，$2 = 打开时多加的参数（--full 或空）
make_launcher() {
  rm -rf "$HOME/Desktop/$1.app" "$HOME/Desktop/$1.command"
  if [ -n "$2" ]; then
    SCRIPT="do shell script quoted form of \"$BASE/open-overlay.sh\" & \" $2\""
  else
    SCRIPT="do shell script quoted form of \"$BASE/open-overlay.sh\""
  fi
  if osacompile -o "$HOME/Desktop/$1.app" -e "$SCRIPT" </dev/null >/dev/null 2>&1; then
    return 0
  fi
  rm -rf "$HOME/Desktop/$1.app"
  if printf '#!/bin/bash\nexec %q %s\n' "$BASE/open-overlay.sh" "$2" >"$HOME/Desktop/$1.command" 2>/dev/null; then
    chmod +x "$HOME/Desktop/$1.command"
    return 0
  fi
  return 1
}

say() { printf '%s\n' "$*"; }
fail() {
  printf '\n✘ %s\n\n' "$*"
}

main
