#!/bin/bash
# queue.sh  name:config[:override] ...   sequential on the 4 big cores
cd "$(dirname "$0")"; source /opt/openEMS/env.sh; export RADIATORS_OPENEMS_THREADS=4
for job in "$@"; do IFS=: read n cfg ov <<<"$job"
  [ -f run_$n/result.json ] && continue
  systemd-run --user --scope -q -p MemoryMax=3G taskset -c 4-7 python3 drive.py $cfg run_$n ${ov:+--lines $ov} > log_$n.txt 2>&1
  echo "DONE $n rc=$?"; python3 zin.py run_$n
done
