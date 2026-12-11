#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

MOD_ROOT="$(cd "$(dirname "$0")/../mod" && pwd)"
APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
GPUI_TYPES="$APP_HOME/gpui-kit.d.ts"

copy_if_changed() {
  local source="$1" destination="$2"
  if [ -L "$destination" ]; then
    rm -f -- "$destination"
  fi
  if [ -d "$destination" ]; then
    printf 'Expected a file at %s\n' "$destination" >&2
    return 1
  fi
  if ! cmp -s "$source" "$destination"; then
    cp -f -- "$source" "$destination"
  fi
}

sync_mod() {
  local source="$MOD_ROOT/$1" destination="$APP_HOME/mods/$1" file
  if [ -L "$destination" ]; then
    rm -f -- "$destination"
  fi
  mkdir -p -- "$destination"
  for file in "$source"/*.js "$source/mod.json" "$source/jsconfig.json"; do
    copy_if_changed "$file" "$destination/${file##*/}"
  done
  for file in "$destination"/*.js; do
    if [ ! -f "$source/${file##*/}" ]; then
      rm -f -- "$file"
    fi
  done
  if [ -f "$GPUI_TYPES" ]; then
    copy_if_changed "$GPUI_TYPES" "$destination/gpui-kit.d.ts"
  fi
  printf 'Synced %s -> %s\n' "$source" "$destination"
}

sync_mod bot-chat
if [ -d "$MOD_ROOT/bot-sheet-side" ]; then
  sync_mod bot-sheet-side
fi

LAYOUT="$MOD_ROOT/layouts/herdr-bot.json"
if [ -f "$LAYOUT" ]; then
  mkdir -p -- "$APP_HOME/layouts"
  copy_if_changed "$LAYOUT" "$APP_HOME/layouts/herdr-bot.json"
  printf 'Synced %s -> %s\n' "$LAYOUT" "$APP_HOME/layouts/herdr-bot.json"
fi
