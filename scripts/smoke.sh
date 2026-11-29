#!/usr/bin/env bash
# Evvy end-to-end smoke (task 27). Signs in the four demo roles via the dev
# backdoor, checks every public/*.html page (200) and one representative API
# per router (with the role that may call it), plus the important 401/403
# role walls. Exits non-zero on the first failure.
#
# Usage:  bash scripts/smoke.sh
# Env:    B / APP_PORT override the base URL (default: APP_PORT from .env,
#         else http://localhost:8080), SLUG overrides the event slug.
set -u

here="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${APP_PORT:-}" ] && [ -z "${B:-}" ] && [ -f "$here/.env" ]; then
  APP_PORT="$(sed -n 's/^APP_PORT=//p' "$here/.env" | head -1)"
fi
B="${B:-http://localhost:${APP_PORT:-8080}}"
S="${SLUG:-tech-forward}"
J=/tmp/evvy-27-smoke
mkdir -p "$J"

fail() { echo "FAIL: $*" >&2; exit 1; }
command -v curl >/dev/null || fail "curl is required"
command -v jq >/dev/null || true

code() { # code <method> <path> [jar] [json-body] -> HTTP status
  local method="$1" path="$2" jar="${3:-}" body="${4:-}"
  local args=(-s -o /dev/null -w '%{http_code}' -X "$method" "$B$path")
  [ -n "$jar" ] && args+=(-b "$J/$jar.jar" -c "$J/$jar.jar")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' -d "$body")
  curl "${args[@]}"
}

expect() { # expect <what> <expected> <method> <path> [jar] [json-body]
  local what="$1" want="$2" method="$3" path="$4" jar="${5:-}" body="${6:-}"
  local got
  got="$(code "$method" "$path" "$jar" "$body")" || fail "$what: curl error"
  if [ "$got" != "$want" ]; then
    fail "$what: expected $want, got $got ($method $B$path)"
  fi
  echo "ok  $what ($got)"
}

expect_in() { # expect_in <what> <want1|want2> <method> <path> [jar] [json-body]
  local what="$1" wants="$2" method="$3" path="$4" jar="${5:-}" body="${6:-}"
  local got
  got="$(code "$method" "$path" "$jar" "$body")" || fail "$what: curl error"
  local ok=false
  local want
  for want in ${wants//|/ }; do
    [ "$got" = "$want" ] && ok=true
  done
  if [ "$ok" = true ]; then
    echo "ok  $what ($got)"
  else
    fail "$what: expected one of $wants, got $got ($method $B$path)"
  fi
}

devlogin() { # devlogin <role> <email>
  expect "dev-login $1" 200 POST /api/auth/dev-login "$1" "{\"email\":\"$2\",\"role\":\"$1\"}"
}

echo "== pages: every public/*.html answers 200 =="
for page in "$here"/public/*.html; do
  name="$(basename "$page")"
  expect "page $name" 200 GET "/$name"
done

echo "== roles =="
devlogin admin admin@example.com
devlogin staff staff@example.com
devlogin speaker speaker@example.com
devlogin attendee attendee@example.com

echo "== one representative API per router =="
expect "health"                       200 GET  /api/health
expect "auth: me (admin)"             200 GET  /api/auth/me admin
expect "users: list (admin)"          200 GET  /api/users admin
expect "events: list (guest)"         200 GET  /api/events
expect "events: config (guest)"       200 GET  "/api/events/$S/config"
expect "checkin: checkpoints (att)"   200 GET  "/api/events/$S/checkpoints" attendee
expect "registrations: my-signups"    200 GET  "/api/events/$S/my-signups" attendee
expect "checkin-sync: roster (staff)" 200 GET  "/api/events/$S/checkins/roster" staff
expect "live: questions (attendee)"   200 GET  "/api/events/$S/questions" attendee
expect "admin-events: list (admin)"   200 GET  /api/admin/events admin
expect "builder: settings wall (anon)" 401 PUT "/api/admin/events/$S/settings"
expect "quiz: list (guest)"           200 GET  "/api/events/$S/quizzes"
expect "ai: assistant trivial q"      200 POST "/api/events/$S/assistant" attendee '{"question":"What is the Wi-Fi password?"}'
# The admin "describe your event" router calls the real LLM: 200 is a draft,
# 502 means the gateway answered unusable JSON — both prove the mounted wall.
expect_in "ai-admin: event-draft (admin)" "200|502" POST "/api/admin/ai/event-draft" admin '{"description":"Two-day tech conference in Bratislava with three parallel tracks"}'
expect "ai-studio: checks (admin)"    200 GET  "/api/admin/ai/check/$S" admin
expect "chat: general (attendee)"     200 GET  "/api/events/$S/channels/general/messages" attendee
expect "stats: (admin)"               200 GET  "/api/events/$S/stats" admin
expect "maps: map (guest)"            200 GET  "/api/events/$S/map"
expect "maps: map/v2 (guest)"         200 GET  "/api/events/$S/map/v2"
expect "map3d: floors (guest)"        200 GET  "/api/events/$S/map/3d"
expect "agenda: mine (attendee)"      200 GET  "/api/events/$S/agenda" attendee
expect "notifications: mine (att)"    200 GET  "/api/events/$S/notifications" attendee
expect "me: prefs (attendee)"        200 GET  /api/me/prefs attendee
expect "lifecycle: export.json"       200 GET  "/api/admin/events/$S/export.json" admin
expect "pages: faq (guest)"           200 GET  "/api/events/$S/pages/faq"
expect "qr: event code (guest)"       200 GET  "/api/events/$S/qr.png"
expect "meetups: list (guest)"        200 GET  "/api/events/$S/meetups"
expect "captions: feed (guest)"       200 GET  "/api/events/$S/captions?session=b1"
expect "trip: my trip (attendee)"     200 GET  "/api/events/$S/trip" attendee
expect "speaker: my page (speaker)"   200 GET  "/api/events/$S/me/speaker" speaker
expect "ops: staff dashboard"         200 GET  "/api/events/$S/staff/dashboard" staff
expect "platform: overview (admin)"   200 GET  /api/platform/overview admin
expect "feedback: summary (staff)"    200 GET  "/api/events/$S/feedback/summary" staff
expect "recap: mine (attendee)"       200 GET  "/api/events/$S/recap" attendee
expect "privacy: my export (att)"     200 GET  /api/me/export attendee
expect "transcribe: recording state"  200 GET  "/api/events/$S/sessions/b1/recording-state"
expect "transcribe: stt status"       200 GET  /api/stt/status admin

echo "== role walls (unauthenticated 401, wrong role 403) =="
expect "platform wall (anon)"         401 GET  /api/platform/overview
expect "stats wall (attendee)"        403 GET  "/api/events/$S/stats" attendee
expect "staff dashboard wall (att)"   403 GET  "/api/events/$S/staff/dashboard" attendee
expect "admin-events wall (attendee)" 403 GET  /api/admin/events attendee

echo "smoke OK — $B (event: $S)"
