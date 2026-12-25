"""Run test batches inside an ephemeral, unmounted, isolated Linux container."""

import json
import subprocess

IMAGE = "sha256:d348349087e79cfc52b4a3eda389c62ff9cee8f71f01cafb9e0f4e3e7eb70c14"
WORKER = """
import concurrent.futures,json,sys,subprocess
def run(job):
    try:
        r=subprocess.run([sys.executable,"-ISB","-c",job],stdin=subprocess.DEVNULL,
           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=.7)
        return r.returncode==0 if r.returncode>=0 else None
    except subprocess.TimeoutExpired:
        return None
with concurrent.futures.ThreadPoolExecutor(3) as ex:
    for line in sys.stdin:
        print(json.dumps(list(ex.map(run,json.loads(line)))),flush=True)
"""


class Sandbox:
    def __enter__(self):
        self.child = subprocess.Popen(
            [
                "docker",
                "run",
                "--rm",
                "-i",
                "--network",
                "none",
                "--read-only",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges",
                "--user",
                "65534:65534",
                "--memory",
                "512m",
                "--pids-limit",
                "32",
                "--cpus",
                "3",
                IMAGE,
                "python",
                "-ISB",
                "-c",
                WORKER,
            ],
            text=True,
            encoding="utf8",
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        return self

    def check(self, codes, imports, tests):
        jobs = ["\n".join([*imports, c, *tests]) for c in codes]
        if any(len(s.encode()) > 60000 for s in jobs):
            raise ValueError("oversized test")
        self.child.stdin.write(json.dumps(jobs) + "\n")
        self.child.stdin.flush()
        result = json.loads(self.child.stdout.readline())
        assert len(result) == len(codes)
        return result

    def __exit__(self, *exc):
        self.child.stdin.close()
        if self.child.wait(timeout=30) != 0:
            raise RuntimeError("sandbox failed")
