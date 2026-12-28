"""Exercise live reload and rollback against an already built local Sprøyt server."""
from pathlib import Path
import argparse
import json
import os
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
LEGACY = ROOT / "crates/sproyt-image-profiles/src/legacy.json"


def exercise(binary, directory):
    path = directory / "profiles.json"
    catalog = json.loads(LEGACY.read_bytes())
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host, port = sock.getsockname()
    base = f"http://{host}:{port}"
    env = {k: v for k, v in os.environ.items() if not k.startswith("SPROYT_")}
    env.update(SPROYT_ENV="test", SPROYT_AUTH_MODE="development", SPROYT_ADDR=f"{host}:{port}",
               SPROYT_COMFYUI_URL="http://127.0.0.1:1", SPROYT_IMAGE_PROFILES_FILE=str(path),
               DATABASE_URL="sqlite://queue.sqlite")

    def request(endpoint):
        with urlopen(base + endpoint, timeout=3) as response:
            return json.load(response)

    def activate(data):
        # Use the exact validation path executed by the PreSync job.
        candidate = json.dumps(data)
        result = subprocess.check_output([binary, "check-image-profiles", "--candidate-env"],
                                         env={**env, "SPROYT_PROFILE_CANDIDATE": candidate},
                                         cwd=directory, timeout=15)
        version = json.loads(result)["version"]
        replacement = path.with_suffix(".new")
        replacement.write_text(candidate, encoding="utf-8")
        replacement.replace(path)
        wait_for(version)
        public = request(endpoint)
        assert public["version"] == version and ".safetensors" not in str(public)
        return public

    def wait_for(version):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and process.poll() is None:
            try:
                state = request("/versionz")["image_profiles"]
                if state["reader"] == "imagegen-profile/v1" and state["mounted"] and state["version"] == version:
                    return
            except URLError:
                pass
            time.sleep(0.2)
        raise RuntimeError(f"server did not converge on {version}")

    endpoint = "/api/v1/imagegen/profiles?participant=profile-test"
    subprocess.run([binary, "migrate"], cwd=directory, env=env, check=True, timeout=60)
    process = subprocess.Popen([binary], cwd=directory, env=env)
    try:
        wait_for(None)
        try:
            request(endpoint)
            raise AssertionError("cold start served an unverified catalog")
        except HTTPError as error:
            assert error.code == 503
        original = activate(catalog)
        catalog["profiles"][1]["loras"][0]["strength"] = 0.6
        changed = activate(catalog)
        assert changed["version"] != original["version"]
        assert "0.6" in changed["profiles"][1]["settings"]
        assert changed["profiles"][0] == original["profiles"][0]
        path.write_text("{}", encoding="utf-8")
        time.sleep(4)
        assert request(endpoint) == changed
        assert activate(json.loads(LEGACY.read_bytes())) == original
        assert process.poll() is None
        print("PASS: cold start, activation, 0.7 -> 0.6, invalid reload, rollback, one process")
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="sproyt-profile-") as work:
        exercise(args.binary.resolve(), Path(work))
