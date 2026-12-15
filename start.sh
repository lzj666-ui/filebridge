#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
echo "FileBridge 正在启动..."
exec node server.js
