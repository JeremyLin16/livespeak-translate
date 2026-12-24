#!/bin/bash
# 全屏字幕（4.11）：整块屏幕显示字幕，放在这台电脑的第二个屏幕上（接到矩阵、分到左右两块大屏）
cd "$(dirname "$0")"
node overlay/launch.js --full "$@"
