#!/usr/bin/env bash
# عامل التوليد: يسحب طلبًا من طابور هيتوستوديو، يولّده على Agnes، ويرجّع النتيجة.
set -uo pipefail

API="${API_BASE%/}"
MODEL="agnes-video-2.5-flash"
# حاجز التكلفة: الموديل المجاني الوحيد المسموح. لا fallback ولا موديل مدفوع.
ALLOWED_MODELS="agnes-video-2.5-flash"
if [ "$MODEL" != "$ALLOWED_MODELS" ]; then
  echo "موديل غير مسموح ($MODEL) — إيقاف قبل أي طلب" >&2
  exit 2
fi
BASE="https://apihub.agnes-ai.com"
START=$(date +%s)
BUDGET="${BUDGET_SECONDS:-780}"
LAST_SUBMIT=0

log() { echo "[$(date -u +%H:%M:%S)] $*"; }

remaining() { echo $(( BUDGET - ( $(date +%s) - START ) )); }

claim() {
  curl -sS -X POST "$API/api/internal/claim" \
    -H "x-relay-key: $RELAY_KEY" \
    -H "content-type: application/json" \
    -d '{}'
}

report() {
  local id="$1" status="$2" video_id="$3" url="$4" error="$5"
  curl -sS -X POST "$API/api/internal/result" \
    -H "x-relay-key: $RELAY_KEY" \
    -H "content-type: application/json" \
    -d "$(python3 - "$id" "$status" "$video_id" "$url" "$error" <<'PY'
import json,sys
i,s,vid,u,e = sys.argv[1:6]
print(json.dumps({"id":i,"status":s,"videoId":vid,"url":u,"error":e}))
PY
)"
}

submit() {
  local prompt="$1" seconds="$2" aspect="$3"
  python3 - "$prompt" "$seconds" "$aspect" <<'PY' > /tmp/payload.json
import json,sys
p,s,a = sys.argv[1:4]
print(json.dumps({"model":"agnes-video-2.5-flash","prompt":p,"seconds":str(s),"mode":"text","size":"720P","aspect_ratio":a}))
PY
  curl -sS -X POST "$BASE/v1/videos" \
    -H "authorization: Bearer $AGNES_API_KEY" \
    -H "content-type: application/json" \
    --data-binary @/tmp/payload.json
}

poll_once() {
  local vid="$1"
  curl -sS "$BASE/agnesapi?video_id=${vid}&model_name=${MODEL}" \
    -H "authorization: Bearer $AGNES_API_KEY"
}

CURRENT_JOB=""
REPORTED=1
cleanup() {
  if [ -n "$CURRENT_JOB" ] && [ "$REPORTED" = "0" ]; then
    log "خروج مبكر — إرجاع $CURRENT_JOB للطابور"
    report "$CURRENT_JOB" "queued" "${CURRENT_VID:-}" "" "worker_exit"
  fi
}
trap cleanup EXIT

while [ "$(remaining)" -gt 45 ]; do
  RESP="$(claim)"
  JOB_ID="$(echo "$RESP" | python3 -c 'import sys,json
try:
  d=json.load(sys.stdin)
except Exception:
  print(""); raise SystemExit
j=d.get("job") or {}
print(j.get("id",""))')"

  if [ -z "$JOB_ID" ]; then
    log "لا يوجد طلب جاهز — انتظار"
    sleep 25
    continue
  fi

  PROMPT="$(echo "$RESP" | python3 -c 'import sys,json;d=json.load(sys.stdin);print((d.get("job") or {}).get("prompt",""))')"
  SECONDS_="$(echo "$RESP" | python3 -c 'import sys,json;d=json.load(sys.stdin);print((d.get("job") or {}).get("seconds",5))')"
  ASPECT="$(echo "$RESP" | python3 -c 'import sys,json;d=json.load(sys.stdin);print((d.get("job") or {}).get("aspect","16:9"))')"
  RESUME="$(echo "$RESP" | python3 -c 'import sys,json;d=json.load(sys.stdin);print((d.get("job") or {}).get("videoId") or "")')"
  CURRENT_JOB="$JOB_ID"
  REPORTED=0
  log "استلمت الطلب $JOB_ID"

  # فاصل دقيقة بين كل إرسال (حد Agnes: طلب واحد في الدقيقة)
  NOW=$(date +%s)
  GAP=$(( NOW - LAST_SUBMIT ))
  if [ "$GAP" -lt 62 ]; then sleep $(( 62 - GAP )); fi

  VIDEO_ID="$RESUME"
  if [ -n "$VIDEO_ID" ]; then log "استكمال مهمة قائمة $VIDEO_ID"; fi
  for attempt in 1 2 3 4 5 6; do
    if [ -n "$VIDEO_ID" ]; then break; fi
    OUT="$(submit "$PROMPT" "$SECONDS_" "$ASPECT")"
    LAST_SUBMIT=$(date +%s)
    VIDEO_ID="$(echo "$OUT" | python3 -c 'import sys,json
try:
  d=json.load(sys.stdin)
except Exception:
  print(""); raise SystemExit
p=d.get("data") or d
print(p.get("video_id") or p.get("id") or "")')"
    if [ -n "$VIDEO_ID" ]; then break; fi
    # لو أي رد فيه مبلغ أكبر من صفر يبقى الموديل بقى بيحاسب — نتوقف فورًا
    if echo "$OUT" | python3 -c '
import sys,json,re
raw=sys.stdin.read()
try: d=json.loads(raw)
except Exception: raise SystemExit(1)
KEYS=re.compile(r"^(cost|price|amount|charge|fee|billing|total_cost|unit_price|usd|total_price)$", re.I)
def walk(o,depth=0):
    if depth>4 or not isinstance(o,(dict,list)): return 0
    t=0
    items=o.items() if isinstance(o,dict) else enumerate(o)
    for k,v in items:
        if isinstance(v,(int,float)) and not isinstance(v,bool) and isinstance(k,str) and KEYS.match(k) and v>0: t+=v
        elif isinstance(v,str) and isinstance(k,str) and KEYS.match(k) and re.fullmatch(r"[0-9.]+",v or "") and float(v)>0: t+=float(v)
        elif isinstance(v,(dict,list)): t+=walk(v,depth+1)
    return t
raise SystemExit(0 if walk(d)>0 else 1)'; then
      log "تحذير: رد Agnes فيه مبلغ — إيقاف الطلبات (billing_detected)"
      report "$JOB_ID" "failed" "" "" "billing_detected"
      exit 2
    fi
    if echo "$OUT" | grep -qi 'queue_full'; then
      log "طابور Agnes ممتلئ — محاولة $attempt"
      if [ "$(remaining)" -lt 70 ]; then break; fi
      sleep 22
    elif echo "$OUT" | grep -qi '1015'; then
      log "حظر 1015 على السيرفر — إيقاف"
      report "$JOB_ID" "queued" "" "" "relay_blocked"
      exit 0
    else
      log "رد غير متوقع: $(echo "$OUT" | head -c 200)"
      sleep 15
    fi
  done

  if [ -z "$VIDEO_ID" ]; then
    log "فشل الإرسال — إرجاع الطلب للطابور"
    report "$JOB_ID" "queued" "" "" "submit_failed"
    REPORTED=1
    continue
  fi
  CURRENT_VID="$VIDEO_ID"

  log "المهمة $VIDEO_ID — متابعة"
  STATUS=""
  while [ "$(remaining)" -gt 20 ]; do
    sleep 10
    P="$(poll_once "$VIDEO_ID")"
    STATUS="$(echo "$P" | python3 -c 'import sys,json
try:
  d=json.load(sys.stdin)
except Exception:
  print("unknown"); raise SystemExit
p=d.get("data") or d
print(p.get("status","unknown"))')"
    if [ "$STATUS" = "completed" ]; then
      URL="$(echo "$P" | python3 -c 'import sys,json;d=json.load(sys.stdin);p=d.get("data") or d;print(p.get("url") or "")')"
      log "خلص: $URL"
      report "$JOB_ID" "done" "$VIDEO_ID" "$URL" ""
      REPORTED=1
      break
    fi
    if [ "$STATUS" = "failed" ]; then
      ERR="$(echo "$P" | python3 -c 'import sys,json;d=json.load(sys.stdin);p=d.get("data") or d;print(p.get("error") or "generation_failed")')"
      log "فشل: $ERR"
      report "$JOB_ID" "failed" "$VIDEO_ID" "" "$ERR"
      REPORTED=1
      break
    fi
  done

  if [ "$STATUS" != "completed" ] && [ "$STATUS" != "failed" ]; then
    log "انتهى الوقت والمهمة لسه شغالة — نرجّعها للطابور"
    report "$JOB_ID" "queued" "$VIDEO_ID" "" "timeout_requeue"
    REPORTED=1
  fi
done

log "انتهى التشغيل"
