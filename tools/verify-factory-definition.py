#!/usr/bin/env python3
"""Check immutable factory YAML and its API comparison fixture."""
import hashlib
import json
from pathlib import Path
import yaml
root = Path(__file__).resolve().parents[1]
path = root / "helm/sproyt/definitions/software-delivery.yaml"
source = path.read_bytes().replace(b"\r\n", b"\n")
blob = hashlib.sha1(b"blob " + str(len(source)).encode() + b"\0" + source).hexdigest()
assert blob == "251ad82b3c02e29a1e1d1aaf285c84bc137bb80a", "factory source drift from 7e2cb8f6"
assert yaml.safe_load(source) == json.loads(path.with_suffix(".json").read_text(encoding="utf-8")), "factory JSON fixture drift"
print("Factory source/JSON match programvarefabrikk 7e2cb8f6 / blob " + blob)
