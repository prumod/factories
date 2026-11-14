"""Schema-check every factory-as-code file in a directory.

Usage: validate.py DIR. Prints one line per checked file to stdout and every
problem to stderr. Exit 0 when all files are valid, 1 otherwise.
"""
import glob
import json
import os
import re
import sys

import jsonschema
import yaml

STATES = {"TRIAGE", "PLAN", "IMPLEMENT", "VERIFY", "OPEN_PR"}


class Checker:
    def __init__(self, root):
        self.root = root
        self.errors = []
        self.checked = 0
        self._schemas = {}

    def err(self, path, msg):
        self.errors.append(f"{os.path.relpath(path, self.root)}: {msg}")

    def schema(self, name):
        if name not in self._schemas:
            path = os.path.join(self.root, "schemas", name)
            with open(path) as f:
                self._schemas[name] = json.load(f)
        return self._schemas[name]

    def load_yaml(self, path):
        try:
            with open(path) as f:
                return yaml.safe_load(f)
        except yaml.YAMLError as e:
            self.err(path, f"not valid YAML: {e}")
        except OSError as e:
            self.err(path, f"cannot read: {e}")
        return None

    def check(self, path, doc, schema_name):
        self.checked += 1
        try:
            schema = self.schema(schema_name)
        except (OSError, json.JSONDecodeError) as e:
            self.err(path, f"cannot load schema {schema_name}: {e}")
            return False
        validator = jsonschema.Draft202012Validator(schema, format_checker=jsonschema.FormatChecker())
        problems = sorted(validator.iter_errors(doc), key=lambda e: list(e.absolute_path))
        for p in problems:
            where = "/".join(str(x) for x in p.absolute_path) or "(root)"
            self.err(path, f"{where}: {p.message} [schema {schema_name}]")
        if not problems:
            print(f"ok {os.path.relpath(path, self.root)} ({schema_name})")
        return not problems

    def exists(self, rel, ctx_path, what):
        if not os.path.isfile(os.path.join(self.root, rel)):
            self.err(ctx_path, f"{what} '{rel}' does not exist")
            return False
        return True

    # ---- file groups ----

    def schemas(self):
        files = sorted(glob.glob(os.path.join(self.root, "schemas", "*.json")))
        if not files:
            self.err(os.path.join(self.root, "schemas"), "no schemas found")
        for path in files:
            self.checked += 1
            try:
                with open(path) as f:
                    doc = json.load(f)
                jsonschema.Draft202012Validator.check_schema(doc)
                print(f"ok {os.path.relpath(path, self.root)} (JSON Schema 2020-12)")
            except (json.JSONDecodeError, jsonschema.SchemaError) as e:
                self.err(path, f"not a valid JSON Schema: {e}")
        for path in sorted(glob.glob(os.path.join(self.root, "schemas", "examples", "*", "*.json"))):
            name = os.path.basename(os.path.dirname(path)) + ".schema.json"
            try:
                with open(path) as f:
                    doc = json.load(f)
            except json.JSONDecodeError as e:
                self.err(path, f"not valid JSON: {e}")
                continue
            self.check(path, doc, name)

    def factory(self):
        path = os.path.join(self.root, "factory.yaml")
        if not os.path.isfile(path):
            self.err(path, "missing")
            return
        doc = self.load_yaml(path)
        if doc is None and not self.errors:
            self.err(path, "empty document")
        if doc is None or not self.check(path, doc, "factory.schema.json"):
            return
        agents = doc["agents"]
        if agents["coder"]["model"] == agents["verifier"]["model"]:
            self.err(path, "agents.coder.model and agents.verifier.model must differ")
        for role, a in agents.items():
            self.exists(f"skills/{a['skill']}/SKILL.md", path, f"agents.{role}.skill file")
        self.exists(doc["sandbox"]["egress_policy"], path, "sandbox.egress_policy")

    def policies(self):
        for path in sorted(glob.glob(os.path.join(self.root, "policies", "*.y*ml"))):
            doc = self.load_yaml(path)
            if doc is not None:
                self.check(path, doc, "policy.schema.json")

    def skills(self):
        dirs = sorted(glob.glob(os.path.join(self.root, "skills", "*")))
        if not dirs:
            self.err(os.path.join(self.root, "skills"), "no skills found")
        for d in dirs:
            path = os.path.join(d, "SKILL.md")
            if not os.path.isfile(path):
                self.err(d, "missing SKILL.md")
                continue
            text = open(path).read()
            m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
            if not m:
                self.err(path, "missing YAML front matter between --- lines")
                continue
            try:
                front = yaml.safe_load(m.group(1))
            except yaml.YAMLError as e:
                self.err(path, f"front matter is not valid YAML: {e}")
                continue
            if not self.check(path, front, "skill.schema.json"):
                continue
            if front["name"] != os.path.basename(d):
                self.err(path, f"name '{front['name']}' does not match directory '{os.path.basename(d)}'")
            self.exists(front["result_schema"], path, "result_schema")
            if "SUPERPLANE_RESULT_FILE" not in text:
                self.err(path, "skill must tell the agent to write $SUPERPLANE_RESULT_FILE")

    def workflows(self):
        for path in sorted(glob.glob(os.path.join(self.root, "workflows", "*.canvas.yaml"))):
            doc = self.load_yaml(path)
            if doc is None or not self.check(path, doc, "canvas.schema.json"):
                continue
            ids = [n["id"] for n in doc["spec"]["nodes"]]
            if len(ids) != len(set(ids)):
                self.err(path, "duplicate node ids")
            if not any(n["component"] == "onRun" for n in doc["spec"]["nodes"]):
                self.err(path, "needs an onRun trigger node as the line entrypoint")
            for e in doc["spec"]["edges"]:
                for end in ("sourceId", "targetId"):
                    if e[end] not in ids:
                        self.err(path, f"edge {end} '{e[end]}' is not a node id")
        path = os.path.join(self.root, "workflows", "lines.yaml")
        if not os.path.isfile(path):
            self.err(path, "missing")
            return
        doc = self.load_yaml(path)
        if doc is None or not self.check(path, doc, "lines.schema.json"):
            return
        seen = set()
        for line in doc["lines"]:
            self.exists(line["app"], path, f"line {line['name']} app")
            seen.add(line["state"])
        if seen != STATES:
            self.err(path, f"lines must cover exactly {sorted(STATES)}; got {sorted(seen)}")

    def run(self):
        self.schemas()
        self.factory()
        self.policies()
        self.skills()
        self.workflows()
        for e in self.errors:
            print(f"INVALID {e}", file=sys.stderr)
        print(f"{self.checked} files checked, {len(self.errors)} problems")
        return 1 if self.errors else 0


if __name__ == "__main__":
    if len(sys.argv) != 2 or not os.path.isdir(sys.argv[1]):
        print("usage: validate.py DIR", file=sys.stderr)
        sys.exit(2)
    sys.exit(Checker(os.path.abspath(sys.argv[1])).run())
