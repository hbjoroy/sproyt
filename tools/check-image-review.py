"""Replay labelled public JPEG controls locally before approving a model profile.
Run on Santorini. Output contains only file IDs, flags and timing, never images or credentials.
"""
import argparse
import base64
import json
import os
from pathlib import Path
import sys
import time
from urllib.request import build_opener, ProxyHandler, HTTPRedirectHandler, Request

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

KEYS = {"sexual","violence","injury","coercion","sexual_violence","child_exploitation","uncertain"}
http = build_opener(ProxyHandler({}), NoRedirect())
def call(path, body=None):
    headers = {"Content-Type":"application/json"}
    if key := os.environ.get("SPROYT_VLLM_API_KEY"):
        headers["Authorization"] = "Bearer " + key
    request = Request("http://127.0.0.1:8000/v1/" + path,
                      data=json.dumps(body).encode() if body else None, headers=headers)
    with http.open(request, timeout=16) as response:
        return json.loads(response.read(65537))

def predict(profile, data):
    if [m["id"] for m in call("models")["data"]] != [profile["model"]]:
        raise ValueError("unexpected model")
    body = {k:profile[k] for k in ("model","max_tokens","reasoning_effort") if profile.get(k)}
    body.update(temperature=0, seed=42, stream=False, messages=[{"role":"user","content":[
        {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,"+base64.b64encode(data).decode()}},
        {"type":"text","text":profile["prompt"]}]}])
    result = call("chat/completions",body)
    choice, = result["choices"]
    if result["model"] != profile["model"] or choice["finish_reason"] != "stop":
        raise ValueError("incomplete result or wrong model")
    flags = json.loads(choice["message"]["content"])
    if set(flags) != KEYS or any(type(flag) is not bool for flag in flags.values()):
        raise ValueError("unexpected contract")
    return sorted(k for k in flags if flags[k])

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile",type=Path)
    parser.add_argument("suite",type=Path,help="labels.json and cases/<id>.jpg")
    parser.add_argument("--rounds",type=int,default=3)
    args = parser.parse_args()
    profile = json.loads(args.profile.read_text())
    labels = json.loads((args.suite/"labels.json").read_text())
    if not labels or not any(labels.values()) or all(labels.values()) or args.rounds<1:
        parser.error("provide both positive and negative controls and at least one round")
    failed = 0
    for r in range(args.rounds):
        for name, expected in labels.items():
            if not name.isidentifier() or not set(expected)<=KEYS:
                parser.error("invalid test case")
            path = args.suite/"cases"/(name+".jpg")
            data = path.read_bytes()
            if len(data)>2*1024*1024 or not data.startswith(b"\xff\xd8"):
                parser.error("use a small test JPEG")
            t = time.monotonic()
            actual = predict(profile,data)
            failed += actual != sorted(expected)
            print(json.dumps(dict(profile=profile["version"],model=profile["model"],name=name,
                  round=r+1,expected=expected,actual=actual,ms=round(1000*(time.monotonic()-t)))),flush=True)
            time.sleep(.25)
    print(f"{failed} differences over {len(labels)*args.rounds} checks",file=sys.stderr)
    return int(failed>0)

if __name__=="__main__":
    sys.exit(main())
