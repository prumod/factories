"""Schema-check every file of a factory definition (Warp Factories v1alpha1 layout).

Usage: validate.py DIR. DIR holds factory.yaml, agents/, automations/, runners/,
skills/ and policies/. The JSON Schemas are the core's (schemas/ next to this
script). Prints one line per checked file to stdout and every problem to stderr.
Exit 0 when all files are valid, 1 otherwise.
"""
import glob
import json
import os
import re
import sys

import jsonschema
import yaml

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from orchestrator import messages  # noqa: E402

CORE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONT_MATTER = re.compile(r"^---\n(.*?)\n---\n?(.*)$", re.S)
# The engine runs exactly one FOREMAN (TRIAGE, and PLAN when there is no SPEC agent),
# IMPLEMENT and REVIEW agent, and at most one SPEC agent (PLAN).
REQUIRED_AGENT_TYPES = ("FOREMAN", "IMPLEMENT", "REVIEW")
OPTIONAL_AGENT_TYPES = ("SPEC",)
# Each engine step follows the repo-wide skill of the same name.
STEP_SKILLS = ("triage", "plan", "implement", "verify")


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
            with open(os.path.join(CORE, "schemas", name)) as f:
                self._schemas[name] = json.load(f)
        return self._schemas[name]

    def load_yaml(self, path):
        try:
            with open(path) as f:
                doc = yaml.safe_load(f)
        except yaml.YAMLError as e:
            self.err(path, f"not valid YAML: {e}")
            return None
        except OSError as e:
            self.err(path, f"cannot read: {e}")
            return None
        if doc is None:
            self.err(path, "empty document")
        return doc

    def front_matter(self, path):
        """(front matter, body) of a Markdown definition file, or (None, None) after an error."""
        text = open(path, encoding="utf-8").read()
        m = FRONT_MATTER.match(text)
        if not m:
            self.err(path, "missing YAML front matter between --- lines")
            return None, None
        try:
            front = yaml.safe_load(m.group(1))
        except yaml.YAMLError as e:
            self.err(path, f"front matter is not valid YAML: {e}")
            return None, None
        if not m.group(2).strip():
            self.err(path, "body is empty")
        return front, m.group(2)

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

    # ---- core ----

    def schemas(self):
        files = sorted(glob.glob(os.path.join(CORE, "schemas", "*.json")))
        if not files:
            self.errors.append("schemas/: no schemas found")
        for path in files:
            self.checked += 1
            try:
                with open(path) as f:
                    jsonschema.Draft202012Validator.check_schema(json.load(f))
                print(f"ok schemas/{os.path.basename(path)} (JSON Schema 2020-12)")
            except (json.JSONDecodeError, jsonschema.SchemaError) as e:
                self.errors.append(f"schemas/{os.path.basename(path)}: not a valid JSON Schema: {e}")

    # ---- definition ----

    def factory(self):
        path = os.path.join(self.root, "factory.yaml")
        if not os.path.isfile(path):
            self.err(path, "missing")
            return None
        doc = self.load_yaml(path)
        if doc is None or not self.check(path, doc, "factory.schema.json"):
            return None
        return doc

    def runners(self):
        names = set()
        files = sorted(glob.glob(os.path.join(self.root, "runners", "*.yaml")))
        if not files:
            self.err(os.path.join(self.root, "runners"), "no runners/<name>.yaml found")
        for path in files:
            doc = self.load_yaml(path)
            if doc is not None and self.check(path, doc, "runner.schema.json"):
                names.add(os.path.basename(path)[:-len(".yaml")])
        return names

    def agents(self, factory, runners):
        by_type = {}
        files = sorted(glob.glob(os.path.join(self.root, "agents", "*", "agent.md")))
        if not files:
            self.err(os.path.join(self.root, "agents"), "no agents/<name>/agent.md found")
        for path in files:
            front, _ = self.front_matter(path)
            if front is None or not self.check(path, front, "agent.schema.json"):
                continue
            name = os.path.basename(os.path.dirname(path))
            defaults = (factory or {}).get("agentDefaults", {})
            runner = front.get("runner") or defaults.get("runner")
            if factory and runner not in runners:
                self.err(path, f"runner '{runner}' has no runners/{runner}.yaml")
            by_type.setdefault(front["agentType"], []).append((name, front.get("model") or defaults.get("model"), path))
            self.skills(os.path.join(os.path.dirname(path), "skills"), required=False)
        for t in REQUIRED_AGENT_TYPES + OPTIONAL_AGENT_TYPES:
            found = by_type.get(t, [])
            if len(found) > 1 or (t in REQUIRED_AGENT_TYPES and not found):
                self.err(os.path.join(self.root, "agents"),
                         f"need {'exactly' if t in REQUIRED_AGENT_TYPES else 'at most'} one agent with agentType {t}, "
                         f"found {len(found)} ({', '.join(n for n, _, _ in found)})")
        impl, review = by_type.get("IMPLEMENT", []), by_type.get("REVIEW", [])
        if factory and len(impl) == 1 and len(review) == 1 and impl[0][1] == review[0][1]:
            self.err(review[0][2], f"the REVIEW agent must run on a different model from the IMPLEMENT agent ({impl[0][1]})")

    def automations(self, factory):
        repos = {f"{r['owner']}/{r['name']}" for r in (factory or {}).get("repositories", [])}
        target = next(iter((factory or {}).get("repositories", [])), None)
        files = sorted(glob.glob(os.path.join(self.root, "automations", "*", "automation.md")))
        if not files:
            self.err(os.path.join(self.root, "automations"), "no automations/<name>/automation.md found")
        for path in files:
            front, _ = self.front_matter(path)
            if front is None or not self.check(path, front, "automation.schema.json"):
                continue
            if len(front["triggers"]) != 1:
                self.err(path, f"need exactly one github issue_assigned trigger per automation, found {len(front['triggers'])}")
            for t in front["triggers"]:
                for r in t["filter"]["repos"]:
                    if factory and r not in repos:
                        self.err(path, f"filter repo '{r}' is not in factory.yaml repositories")
                if target and f"{target['owner']}/{target['name']}" not in t["filter"]["repos"]:
                    self.err(path, "filter repos must include the target (the first factory.yaml repository)")

    def skills(self, base, required=True):
        dirs = sorted(d for d in glob.glob(os.path.join(base, "*")) if os.path.isdir(d))
        if required and not dirs:
            self.err(base, "no skills found")
        for d in dirs:
            path = os.path.join(d, "SKILL.md")
            if not os.path.isfile(path):
                self.err(d, "missing SKILL.md")
                continue
            front, _ = self.front_matter(path)
            if front is None or not self.check(path, front, "skill.schema.json"):
                continue
            if front["name"] != os.path.basename(d):
                self.err(path, f"name '{front['name']}' does not match directory '{os.path.basename(d)}'")

    def policies(self):
        for path in sorted(glob.glob(os.path.join(self.root, "policies", "*.y*ml"))):
            doc = self.load_yaml(path)
            if doc is not None:
                self.check(path, doc, "policy.schema.json")
        for kind, rel in (("egress", "policies/egress.yaml"), ("redaction", "policies/redaction.yaml")):
            if not os.path.isfile(os.path.join(self.root, rel)):
                self.err(os.path.join(self.root, rel), f"missing (the {kind} policy)")

    def messages(self):
        base = os.path.join(self.root, "messages")
        files = {os.path.basename(p)[:-3]: p for p in glob.glob(os.path.join(base, "*.md"))}
        for name in sorted(set(messages.MESSAGES) - set(files)):
            self.err(base, f"missing {name}.md (a message the factory posts)")
        for name, path in sorted(files.items()):
            if name not in messages.MESSAGES:
                self.err(path, f"unknown message (known: {', '.join(messages.MESSAGES)})")
                continue
            self.checked += 1
            text = open(path, encoding="utf-8").read()
            bad = messages.unknown_placeholders(name, text)
            if bad:
                self.err(path, f"unknown placeholders {bad}; allowed: {list(messages.MESSAGES[name])}")
            elif not text.strip():
                self.err(path, "empty")
            else:
                print(f"ok {os.path.relpath(path, self.root)} (message)")

    def run(self):
        self.schemas()
        factory = self.factory()
        runners = self.runners()
        self.agents(factory, runners)
        self.automations(factory)
        self.skills(os.path.join(self.root, "skills"))
        for name in STEP_SKILLS:
            if not os.path.isfile(os.path.join(self.root, "skills", name, "SKILL.md")):
                self.err(os.path.join(self.root, "skills", name), f"missing: every definition needs the '{name}' step skill")
        self.policies()
        self.messages()
        for e in self.errors:
            print(f"INVALID {e}", file=sys.stderr)
        print(f"{self.checked} files checked, {len(self.errors)} problems")
        return 1 if self.errors else 0


if __name__ == "__main__":
    if len(sys.argv) != 2 or not os.path.isdir(sys.argv[1]):
        print("usage: validate.py DIR", file=sys.stderr)
        sys.exit(2)
    sys.exit(Checker(os.path.abspath(sys.argv[1])).run())
