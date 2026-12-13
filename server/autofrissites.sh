#!/usr/bin/env bash
# PIC-ASS-O játékszerver — automatikus frissítés (v4.76).
# A picasso-frissites.timer 5 percenként futtatja. Ha a GitHubon a szerver ágán
# (/etc/picasso-branch, alapból main) a server/ mappa megváltozott, lefuttatja a
# telepites.sh-t, ami frissít és újraindít. Játék közben nem indít újra: ha van
# nyitott szoba, kivár (legfeljebb 2 órát), utána akkor is frissít.
set -euo pipefail

DIR=/opt/pic-ass-o
BRANCH=$(cat /etc/picasso-branch 2>/dev/null || echo main)
WAIT_FILE=/var/lib/picasso-frissites.varakozik

git -C "$DIR" fetch -q --depth 1 origin "$BRANCH"
REMOTE=$(git -C "$DIR" rev-parse FETCH_HEAD)
LOCAL=$(git -C "$DIR" rev-parse HEAD)
[ "$REMOTE" = "$LOCAL" ] && { rm -f "$WAIT_FILE"; exit 0; }

# Ha a szervert nem érinti a változás (pl. csak szóképek), újraindítás nélkül igazítjuk.
if git -C "$DIR" diff --quiet "$LOCAL" "$REMOTE" -- server/; then
  git -C "$DIR" reset -q --hard "$REMOTE"
  rm -f "$WAIT_FILE"
  exit 0
fi

ROOMS=$(curl -fsS -m 5 http://127.0.0.1:8787/api/health 2>/dev/null | sed -n 's/.*"rooms":\([0-9]*\).*/\1/p')
if [ "${ROOMS:-0}" -gt 0 ]; then
  [ -f "$WAIT_FILE" ] || date +%s > "$WAIT_FILE"
  if [ $(( $(date +%s) - $(cat "$WAIT_FILE") )) -lt 7200 ]; then
    echo "Új szerververzió ($REMOTE), de $ROOMS szoba nyitva — később frissítek."
    exit 0
  fi
  echo "2 órája várok, most akkor is frissítek."
fi

echo "Frissítés: $LOCAL -> $REMOTE ($BRANCH ág)"
rm -f "$WAIT_FILE"
# exec: a telepítő átírhatja ezt a fájlt is, utána innen már semmit nem olvasunk
exec env BRANCH="$BRANCH" bash "$DIR/server/telepites.sh"
