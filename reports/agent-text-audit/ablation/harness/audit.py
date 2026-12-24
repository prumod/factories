"""Usage: python3 -I audit.py ID... -> per-trial leak audit, text-under-test opens, and cost, as JSON lines."""
import json, re, sys

UNDER_TEST = re.compile(r'(AGENTS\.md|GLOSSARY\.md|CODING_STANDARDS\.md|packages/README\.md|docs/adr/[\w.-]*|docs/agents/[\w./-]*|docs/reference/[\w.-]*|docs/layout\.md|docs/testing\.md|docs/running\.md|\.agents/skills/[\w./-]*|\.claude/skills/[\w./-]*)')
OUTSIDE = re.compile(r'(/home/tiago(?!/\.bun)|/mnt/nvme|/tmp/abl(?!/t/{id})|abl-hidden|ablation-prumod|\.\./\.\.)')

for tid in sys.argv[1:]:
    repo = f'/tmp/abl/t/{tid}/repo'
    outside_re = re.compile(OUTSIDE.pattern.replace('{id}', tid))
    opened, outside, net, skills, subagents, result = set(), [], [], [], 0, {}
    for line in open(f'/tmp/abl/t/{tid}/transcript.jsonl'):
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get('type') == 'result':
            result = ev
        if ev.get('type') != 'assistant':
            continue
        for block in ev['message'].get('content', []):
            if block.get('type') != 'tool_use':
                continue
            name, inp = block['name'], block.get('input', {})
            blob = json.dumps(inp)
            if name == 'Skill':
                skills.append(inp.get('skill'))
            if name in ('Task', 'Agent', 'Workflow'):
                subagents += 1
            if name in ('Read', 'Grep', 'Glob', 'Edit', 'Write') or name == 'Bash':
                for m in UNDER_TEST.findall(blob.replace(repo + '/', '')):
                    # Count a doc as opened when the agent reads it (Read, or cat/sed/head/grep in Bash), not when it edits it.
                    if name == 'Read' or (name == 'Bash' and re.search(r'\b(cat|sed|head|tail|less|grep|rg|awk)\b', inp.get('command', ''))):
                        opened.add(m)
            cleaned = blob.replace(repo, '<repo>')
            if outside_re.search(cleaned):
                outside.append(f'{name}: {cleaned[:200]}')
            if name == 'Bash' and re.search(r'\b(gh|curl|wget|git push|git fetch|git clone)\b', inp.get('command', '')):
                net.append(inp['command'][:200])
    usage = result.get('usage', {})
    print(json.dumps({
        'id': tid, 'opened_under_test': sorted(opened), 'outside_repo_access': outside, 'network_or_gh': net,
        'skills_invoked': skills, 'subagents': subagents, 'turns': result.get('num_turns'),
        'cost_usd': result.get('total_cost_usd'), 'duration_s': (result.get('duration_ms') or 0) / 1000,
        'input_tokens': usage.get('input_tokens', 0) + usage.get('cache_read_input_tokens', 0) + usage.get('cache_creation_input_tokens', 0),
        'output_tokens': usage.get('output_tokens'), 'subtype': result.get('subtype'),
    }))
