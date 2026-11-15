---
name: ui-evidence
description: Capture a screenshot of the target app's UI inside the sandbox as review evidence.
---

# UI evidence

OpenSandbox has no screenshot call, so the screenshot is taken inside the
sandbox and the factory copies it out.

1. In `/workspace/repo`, start the app in the background: `npm start &`. It
   listens on port 3000. Wait until `curl -s http://localhost:3000/` answers.
2. Run `factory-screenshot http://localhost:3000/ /workspace/.factory/evidence/screenshot.png`.
3. List it in the result's `evidence` as
   `{"kind": "screenshot", "path": ".factory/evidence/screenshot.png"}`.
4. Stop the app.
