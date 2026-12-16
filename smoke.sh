#!/bin/sh
# Smoke-test a running minter (default http://127.0.0.1:3000) in sandbox mode.
# No secrets are printed; the LiveKit client token is redacted in output.
BASE="${1:-http://127.0.0.1:3000}"
echo "== health =="
curl -s "$BASE/api/health"; echo
echo "== avatars (count) =="
curl -s "$BASE/api/avatars" | python3 -c "import json,sys; print('count:', json.load(sys.stdin)['count'])"
echo "== launch-form sandbox =="
RESP=$(curl -s -X POST "$BASE/api/launch-form" -H 'Content-Type: application/json' -d '{"sandbox":true}')
echo "$RESP" | python3 -c "import json,sys; d=json.load(sys.stdin); print({k:(('<token len=%d>'%len(v)) if 'token' in k else v) for k,v in d.items()})"
SID=$(echo "$RESP" | python3 -c "import json,sys; print(json.load(sys.stdin).get('session_id',''))")
echo "== keep-alive ($SID) =="
curl -s -X POST "$BASE/api/keep-alive" -H 'Content-Type: application/json' -d "{\"session_id\":\"$SID\"}"; echo
echo "== session-stop ($SID) =="
curl -s -X POST "$BASE/api/session-stop" -H 'Content-Type: application/json' -d "{\"session_id\":\"$SID\",\"reason\":\"USER_CLOSED\"}"; echo
