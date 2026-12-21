#!/usr/bin/python3 -I
"""One runner identity, one outstanding claim and one agent at a time."""

import ctypes
import http.client
import json
import os
import re
import signal
import ssl
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit


BIN = "/usr/local/bin/"
POLL_SECONDS = 20
HEARTBEAT_SECONDS = 5
RENEW_SECONDS = 600
REPORTER_RETRY_SECONDS = 5
PR_SET_DUMPABLE = 4
PR_SET_CHILD_SUBREAPER = 36
STOP_SECONDS = 30  # Leave room for cleanup and reporting within Bunny's 60 seconds.
MAX_BODY = 96 * 1024
ID = re.compile(r"[a-zA-Z0-9._-]{1,128}")
TOKEN = re.compile(rb"[a-zA-Z0-9_-]{43}")
JOB_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


class DispatchFailed(Exception):
    """The failed order has already been reported and logged."""


class Drained(Exception):
    """SIGTERM interrupted a long poll or a wait for the agent."""


class Unavailable(Exception):
    """A retryable network or manager failure."""


class Refused(Exception):
    """An invalid order, rejected proof or unexpected manager response."""


def reason(error):
    # Only our exceptions carry a fixed route and numeric HTTP status.
    # Never log exception text, response bodies, order fields or argv.
    route, status = error.args if isinstance(error, (Refused, Unavailable)) else ("local", None)
    detail = f"route={route} error={type(error.__cause__ or error).__name__}"
    return detail if status is None else f"{detail} status={status}"


class Manager:
    def __init__(self):
        # Protect the supervisor before accepting any credentials. Adopt detached
        # descendants so job teardown also works under a container init process.
        prctl = ctypes.CDLL(None).prctl
        if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0 or
                prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0):
            raise ValueError("supervisor process protections unavailable")
        url = urlsplit(os.environ["MAGICKITES_MANAGER_URL"])
        runner = os.environ["MAGICKITES_RUNNER_ID"]
        app = os.environ["BUNNYNET_MC_APPID"]
        token = sys.stdin.buffer.readline(45).rstrip(b"\n")
        sys.stdin.close()
        if (url.scheme != "https" or not url.hostname or url.username is not None
                or url.query or url.fragment or url.path not in ("", "/")
                or not ID.fullmatch(runner) or not ID.fullmatch(app) or not TOKEN.fullmatch(token)):
            raise ValueError
        self.host, self.port = url.hostname, url.port
        self.context = ssl.create_default_context()
        self.identity = {"X-MagicKites-Runner-Id": runner, "X-MagicKites-App-Id": app,
                         "Content-Type": "application/json"}
        self.token = token
        self.renew_at = 0

    def post(self, route, body, timeout=3):
        # Never follow redirects or send credentials to a proxy from the job environment.
        conn = http.client.HTTPSConnection(self.host, self.port, timeout=timeout, context=self.context)
        try:
            headers = {**self.identity, "Authorization": b"Bearer " + self.token}
            conn.request("POST", "/v1/runner/" + route, body, headers)
            response = conn.getresponse()
            data = response.read(MAX_BODY + 1)
            if len(data) > MAX_BODY:
                raise Refused(route, response.status)
            return response.status, data
        except (OSError, http.client.HTTPException) as error:
            raise Unavailable(route, None) from error
        finally:
            conn.close()

    def renew(self):
        if time.monotonic() >= self.renew_at:
            token = self.request_once("renew", b"")
            if not TOKEN.fullmatch(token):
                raise Refused("renew", 200)
            self.token = token
            self.renew_at = time.monotonic() + RENEW_SECONDS

    def request(self, route, payload):
        data = self.request_once(route, json.dumps(payload).encode())
        if data is None:
            return {"action": "idle" if route == "claim" else "continue"}
        try:
            result = json.loads(data)
        except (ValueError, RecursionError) as error:
            raise Refused(route, 200) from error
        if not isinstance(result, dict):
            raise Refused(route, 200)
        return result

    def request_once(self, route, body):
        status, data = self.post(route, body, POLL_SECONDS + 5 if route == "claim" else 3)
        if status == 200:
            return data
        if status == 204 and route != "renew":
            return None
        if status in (408, 429) or status >= 500:
            raise Unavailable(route, status)
        raise Refused(route, status)


def relay_telemetry(manager, reporter):
    # Keep slow telemetry independent of dispatch. A report refused during
    # credential rotation is retained by the reporter's normal retry path.
    try:
        while True:
            line = reporter.stdout.readline(MAX_BODY + 1)
            if not line or not line.endswith(b"\n"):
                return
            try:
                status, _ = manager.post("telemetry", line)
            except (Unavailable, Refused):
                status = 0
            reporter.stdin.write(b"%03d\n" % status)
            reporter.stdin.flush()
    except OSError:
        pass
    finally:
        reporter.stdout.close()
        try:
            reporter.stdin.close()
        except BrokenPipeError:
            pass


def start_reporter(manager):
    if not os.getenv("BUNNYNET_MC_PODID"):
        return None
    try:
        reporter = subprocess.Popen(
            ["nice", "-n", "19", BIN + "bunny-telemetry-reporter", "--managed"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        return None
    threading.Thread(target=relay_telemetry, args=(manager, reporter), daemon=True).start()
    return reporter


def launch(order):
    # A fresh environment for each order. No provider credential is stored in
    # the supervisor environment, telemetry state, cleanup process or next job.
    env = dict(os.environ, MAGICKITES_SUPERVISED_JOB="1")
    common = {"action", "source", "claimId"}
    if order.get("source") == "buildkite" and order.keys() == common | {"jobId", "agentToken"}:
        job, token = order["jobId"], order["agentToken"]
        if (not env.get("BUILDKITE_AGENT_QUEUE") or not isinstance(job, str) or not JOB_ID.fullmatch(job)
                or not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,4096}", token)):
            raise Refused("claim", 200)
        env.update(RUNNER_MODE="buildkite", BUILDKITE_AGENT_TOKEN=token)
        command = [BIN + "bunny-buildkite-entrypoint", "start", "--acquire-job", job, "--reflect-exit-status"]
    elif order.get("source") == "github" and order.keys() == common | {"runnerName", "jitConfig"}:
        name, config = order["runnerName"], order["jitConfig"]
        if (not isinstance(name, str) or not ID.fullmatch(name) or len(name) > 64
                or not isinstance(config, str) or not re.fullmatch(r"[A-Za-z0-9_+/-]+=*", config)):
            raise Refused("claim", 200)
        env.update(RUNNER_MODE="github-actions", GITHUB_ACTIONS_RUNNER_NAME=name, GITHUB_ACTIONS_JIT_CONFIG=config)
        command = [BIN + "bunny-github-actions-entrypoint", "start"]
    else:
        raise Refused("claim", 200)
    return subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, start_new_session=True)


def stop_group(process, timeout):
    forced = False
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout)
        except subprocess.TimeoutExpired:
            forced = True
    # Stop remaining helpers in the same group before the next order.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()
    return forced


def reap_helpers(reporter):
    # The agent has been waited for. The reporter is the only persistent
    # direct child. Re-scan as each generation of orphans is adopted.
    deadline = time.monotonic() + 2
    try:
        while time.monotonic() < deadline:
            with open("/proc/thread-self/children", encoding="ascii") as children:
                helpers = set(map(int, children.read().split()))
            if reporter is not None:
                helpers.discard(reporter.pid)
            if not helpers:
                return "ok"
            for pid in helpers:
                # Only signal our own live, unreaped children. No other thread waits on them.
                try:
                    reaped, _ = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError:
                    # The snapshot is stale. Re-scan before declaring cleanup complete.
                    continue
                if not reaped:
                    os.kill(pid, signal.SIGKILL)
            time.sleep(0.01)
    except (OSError, ValueError) as error:
        return type(error).__name__
    return "timeout"


def cleanup(source):
    env = dict(os.environ, MAGICKITES_SUPERVISED_JOB="1")
    if source == "github" and env.get("GITHUB_ACTIONS_WORK_DIR"):
        env.setdefault("BK_BUNNY_BUILDS_DIR", env["GITHUB_ACTIONS_WORK_DIR"])
    try:
        process = subprocess.Popen([BIN + "bunny-cleanup-job", "--post-job"], env=env,
                                   stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            code = process.wait(timeout=12)
            return "ok" if code == 0 else f"exit-{code}"
        except subprocess.TimeoutExpired:
            stop_group(process, 0)
            return "timeout"
    except OSError as error:
        return type(error).__name__


class Supervisor:
    def __init__(self, manager):
        self.manager = manager
        self.stopping = threading.Event()
        self.interruptible = False
        self.reporter = None
        self.reporter_retry_at = 0

    def ensure_reporter(self):
        if self.reporter is not None and self.reporter.poll() is not None:
            stop_group(self.reporter, 0)
            self.reporter = None
        if self.reporter is None and time.monotonic() >= self.reporter_retry_at:
            self.reporter = start_reporter(self.manager)
            self.reporter_retry_at = time.monotonic() + REPORTER_RETRY_SECONDS

    def stop(self, _signal, _frame):
        self.stopping.set()
        if self.interruptible:
            raise Drained

    def report(self, claim, event, **fields):
        for attempt in range(3):
            try:
                self.manager.renew()
                reply = self.manager.request("report", {"claimId": claim, "event": event, **fields})
                if reply.get("action") not in ("continue", "cancel", "drain"):
                    raise Refused("report", 200)
                return reply["action"]
            except (Unavailable, Refused) as error:
                # A malformed success is a missing acknowledgement, not a
                # rejected claim. Retry this idempotent heartbeat within budget.
                if isinstance(error, Refused) and not (
                    event == "heartbeat" and error.args == ("report", 200)
                ):
                    raise
                if attempt == 2 or self.stopping.wait(1 << attempt):
                    raise

    def execute(self, order):
        claim, source = order.get("claimId"), order.get("source")
        if not isinstance(claim, str) or not ID.fullmatch(claim):
            raise Refused("claim", 200)
        child = None
        failure = None
        event = "launch"
        status = 127
        cancelled = False
        drain = False
        try:
            child = launch(order)
            order.clear()
            event = "started"
            while True:
                self.ensure_reporter()
                action = self.report(claim, event)
                drain |= action == "drain"
                if action == "cancel" or self.stopping.is_set():
                    cancelled = True
                    break
                try:
                    self.interruptible = True
                    if not self.stopping.is_set():
                        child.wait(timeout=HEARTBEAT_SECONDS)
                    break
                except subprocess.TimeoutExpired:
                    event = "heartbeat"
                except Drained:
                    break
                finally:
                    self.interruptible = False
        except (OSError, Unavailable, Refused) as error:
            failure = error
            cancelled = child is not None
        finally:
            cancelled |= self.stopping.is_set()
            if child:
                drain |= stop_group(child, STOP_SECONDS)
                code = child.returncode
                status = code if code >= 0 else 128 - code
            reap = reap_helpers(self.reporter)
            sweep = cleanup(source)
            cleaned = reap == sweep == "ok"
        outcome = (f"exitStatus={status} cancelled={str(cancelled).lower()} "
                   f"cleanupOk={str(cleaned).lower()} reap={reap} cleanup={sweep}")
        detail = f"{reason(failure)} event={event}" if failure else ""
        try:
            action = self.report(claim, "finished", exitStatus=status, cancelled=cancelled, cleanupOk=cleaned)
        except (OSError, Unavailable, Refused) as error:
            detail = f"{detail} {reason(error)} event=finished".strip()
        if detail or not cleaned:
            if not detail:
                detail = "route=report event=finished error=CleanupFailed"
            print(f"bunny runner: dispatch failed {detail} {outcome}", file=sys.stderr)
            raise DispatchFailed
        if drain or action == "drain" or self.stopping.is_set():
            cause = "signal" if self.stopping.is_set() else "cancel" if cancelled else "drain"
            print(f"bunny runner: dispatch stopped route=report reason={cause} {outcome}", file=sys.stderr)
            return True
        return False

    def run(self):
        # Bunny can start the container before the manager records its app ID.
        # Allow the same two minutes as the manager's uncertain create readback.
        adoption_deadline = time.monotonic() + 120
        delay = 1
        try:
            while not self.stopping.is_set():
                try:
                    self.manager.renew()
                    self.ensure_reporter()
                    started = time.monotonic()
                    try:
                        self.interruptible = True
                        if self.stopping.is_set():
                            break
                        request = {"waitSeconds": POLL_SECONDS}
                        pod = os.getenv("BUNNYNET_MC_PODID", "")
                        if ID.fullmatch(pod):
                            request["podId"] = pod
                        order = self.manager.request("claim", request)
                    finally:
                        self.interruptible = False
                    # Back off if a proxy or manager returns empty polls immediately.
                    if order.get("action") == "idle" and time.monotonic() - started < 1:
                        raise Unavailable("claim", 204)
                except Drained:
                    break
                except (Unavailable, Refused) as error:
                    if isinstance(error, Refused):
                        if self.manager.renew_at or error.args != ("renew", 401):
                            raise
                        delay = min(delay, adoption_deadline - time.monotonic())
                        if delay <= 0:
                            raise
                    self.stopping.wait(delay)
                    delay = min(30, delay * 2)
                    continue
                delay = 1
                if self.stopping.is_set() or order.get("action") == "drain":
                    break
                if order.get("action") == "idle":
                    continue
                if order.get("action") != "run":
                    raise Refused("claim", 200)
                if self.execute(order):
                    break
        finally:
            if self.reporter:
                stop_group(self.reporter, 1)
            reap_helpers(None)


def main():
    # The manager supplies no persistent provider credentials in this mode.
    if any(os.getenv(key) for key in (
        "BUILDKITE_AGENT_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ACTIONS_TOKEN",
        "GITHUB_ACTIONS_TOKEN_FILE", "GITHUB_ACTIONS_JIT_CONFIG", "GITHUB_ACTIONS_JIT_CONFIG_FILE",
        "BK_BUNNY_TELEMETRY_TOKEN",
    )):
        print("bunny runner: supervised mode requires per-order credentials", file=sys.stderr)
        return 64
    try:
        supervisor = Supervisor(Manager())
    except (AttributeError, KeyError, OSError, ValueError):
        print("bunny runner: invalid supervisor configuration or unavailable process protections", file=sys.stderr)
        return 64
    signal.signal(signal.SIGTERM, supervisor.stop)
    signal.signal(signal.SIGINT, supervisor.stop)
    try:
        supervisor.run()
    except DispatchFailed:
        return 1
    except (Refused, Unavailable, OSError) as error:
        detail = reason(error)
        if not supervisor.manager.renew_at and error.args == ("renew", 401):
            detail += " bootstrap rejected (possibly rotated)"
        print(f"bunny runner: dispatch failed {detail} cleanupOk=unknown", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
