#!/usr/bin/env bash
# A stand-in for date(1) in tests: STUB_WEEKDAY answers `date -u +%u` (7 is Sunday) and
# STUB_TIMESTAMP answers the format of a backup's name; everything else is the real date.
case "$*" in
  "-u +%u") if [[ -n ${STUB_WEEKDAY:-} ]]; then echo "$STUB_WEEKDAY"; exit 0; fi ;;
  "-u +%Y%m%dT%H%M%SZ") if [[ -n ${STUB_TIMESTAMP:-} ]]; then echo "$STUB_TIMESTAMP"; exit 0; fi ;;
esac
exec /bin/date "$@"
