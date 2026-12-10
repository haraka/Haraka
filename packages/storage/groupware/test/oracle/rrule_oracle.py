"""First instances of RRULEs by python-dateutil (BSD-3), the differential oracle for dateutil-diff.ts.

Not named dateutil.py: the script directory comes first on sys.path and would shadow the package.
"""

import json
import signal
import sys
from datetime import datetime, timedelta

from dateutil.rrule import rrulestr


def timeout(_signum, _frame):
    raise TimeoutError


def first(case):
    start = datetime.strptime(case["start"], "%Y%m%dT%H%M%S")
    end = start + timedelta(milliseconds=case["horizon"])
    out = []
    for d in rrulestr(case["rule"], dtstart=start):
        if d > end or len(out) >= case["n"]:
            break
        out.append(d.strftime("%Y-%m-%dT%H:%M:%S"))
    return out


def main(src, dst):
    signal.signal(signal.SIGALRM, timeout)
    results = []
    for case in json.load(open(src)):
        # dateutil never returns from a rule no instance meets before the year 9999.
        signal.alarm(5)
        try:
            results.append(first(case))
        except TimeoutError:
            results.append(None)
        finally:
            signal.alarm(0)
    json.dump(results, open(dst, "w"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
