"""Isolated public smoke tests and reproductions. No hidden tests or answer fields."""
import ast
import json
import re
import subprocess
import textwrap
import time
import uuid

# Overlay just the selected source module in memory. Never mount a host checkout.
RUN = """
import importlib, importlib.abc, importlib.util, json, os, sys, traceback
item = json.load(sys.stdin)
path = '/testbed/' + item['path']
if open(path, 'rb').read().replace(b'\\r\\n', b'\\n') != item['source'].encode():
    raise RuntimeError('source mismatch')
name = os.path.basename(path)[:-3]
directory = os.path.dirname(path)
names = [] if name == '__init__' else [name]
while os.path.isfile(os.path.join(directory, '__init__.py')):
    names.insert(0, os.path.basename(directory))
    directory = os.path.dirname(directory)
sys.path.insert(0, directory)
target = '.'.join(names)
class Overlay(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    used = False
    def find_spec(self, fullname, path=None, target=None):
        if fullname == '.'.join(names):
            return importlib.util.spec_from_file_location(fullname, '/testbed/' + item['path'], loader=self)
    def create_module(self, spec):
        return None
    def exec_module(self, module):
        self.used = True
        exec(compile(item['code'], path, 'exec'), module.__dict__)
overlay = Overlay()
sys.meta_path.insert(0, overlay)
error = None
try:
    if item['example'] is None:
        importlib.import_module(target)
    else:
        exec(compile(item['example'], '<issue>', 'exec'), {'__name__':'__main__'})
except BaseException as exc:
    error = type(exc).__name__
print('RR_RESULT', json.dumps(dict(loaded=overlay.used, error=error)))
"""


def examples(issue):
    blocks = re.findall(r"^```[ \t]*(?:py|python)?[ \t]*\n(.*?)^```[ \t]*$",
                        issue.replace("\r", ""), re.I | re.M | re.S)
    for block in blocks:
        code = textwrap.dedent(block)
        if re.search(r"^>>> ", code, re.M):
            code = "\n".join(line[4:] for line in code.splitlines() if line.startswith((">>> ", "... ")))
        try:
            parsed = ast.parse(code)
        except SyntaxError:
            continue
        if any(isinstance(node, ast.Call) for node in ast.walk(parsed)):
            yield code


def run(image, task, code, example):
    name = "rr-public-" + uuid.uuid4().hex
    args = ["docker", "run", "--pull=never", "--rm", "--name", name, "--network=none",
            "--read-only", "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--memory=1536m", "--cpus=2", "--pids-limit=96", "--tmpfs=/tmp:rw,nosuid,size=96m",
            "-e", "HOME=/tmp", "-e", "MPLBACKEND=Agg", "-e", "OPENBLAS_NUM_THREADS=1",
            "-w", "/testbed", "-i", "--entrypoint", "/opt/miniconda3/envs/testbed/bin/python",
            image, "-B", "-c", RUN]
    data = dict(path=task["path"], source=task["source"], code=code, example=example)
    try:
        proc = subprocess.run(args, input=json.dumps(data).encode(), capture_output=True, timeout=45, check=False)
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
        return dict(loaded=False, error="timeout")
    if proc.returncode == 0 and b"RR_RESULT " in proc.stdout:
        return json.loads(proc.stdout.rsplit(b"RR_RESULT ", 1)[1])
    raise RuntimeError(proc.stderr[-500:].decode("utf8", "replace"))


def decision(base, current, errors):
    regression = any(a["loaded"] and not a["error"] and b["loaded"] and b["error"]
                     for a, b in zip(base, current, strict=True))
    cleared = any(a["loaded"] and b["loaded"] and a["error"] in errors and not b["error"]
                  for a, b in zip(base[1:], current[1:], strict=True))
    return "reject" if regression else "prefer" if cleared else "neutral"


def probe(image, task, candidates):
    start = time.monotonic()
    cases = [None, *list(examples(task["issue"]))[:2]]
    errors = set(re.findall(r"\b\w+(?:Error|Exception)\b", task["issue"])) | {"AssertionError"}
    base = [run(image, task, task["source"], case) for case in cases]
    results = {}
    for key, code in candidates.items():
        current = [run(image, task, code, case) for case in cases]
        results[key] = dict(outcomes=current, decision=decision(base, current, errors))
    return dict(base=base, candidates=results, seconds=round(time.monotonic() - start, 3))
