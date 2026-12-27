/**
 * Streaming, copy-on-write transcript parser shared by apps/backend and apps/browser.
 * Lines split on `\n` only, so line numbers agree with the raw view, and a raw U+2028 inside
 * a JSON string stays inside its line.
 */

/** Tools that start a subagent in Claude Code. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** Where the agent's repository sits in its sandbox: paths are shown relative to it. */
const REPO_PREFIX = "/workspace/repo/";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const stringOrNull = (value) => (typeof value === "string" ? value : null);
const textValue = (value) => (typeof value === "string" ? value : "");
const finiteNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function msFromSeconds(value) {
  const seconds = finiteNumber(value);
  return seconds === null ? null : seconds * 1000;
}

const firstLine = (input) => input.split("\n", 1)[0] ?? "";

function codepointCompare(left, right) {
  const leftChars = Array.from(left);
  const rightChars = Array.from(right);
  const limit = Math.min(leftChars.length, rightChars.length);
  for (let i = 0; i < limit; i++) {
    const diff = leftChars[i].codePointAt(0) - rightChars[i].codePointAt(0);
    if (diff !== 0) return diff;
  }
  return leftChars.length - rightChars.length;
}

/** The file a call's input names, relative to the repository; "" when it names none. */
function repoFile(input) {
  const path = textValue(input.file_path) || textValue(input.notebook_path) || textValue(input.path);
  return path.startsWith(REPO_PREFIX) ? path.slice(REPO_PREFIX.length) : path;
}

/** What a call did, in one line. */
function summarise(input) {
  const summarySource =
    textValue(input.command) ||
    repoFile(input) ||
    textValue(input.pattern) ||
    textValue(input.description) ||
    textValue(input.url) ||
    textValue(input.query) ||
    textValue(Object.values(input).find((entry) => typeof entry === "string"));
  return firstLine(summarySource);
}

/** A call that has no result yet. */
function newToolCall(id, name, input, line, parentId) {
  return {
    kind: "tool",
    id,
    name,
    input,
    summary: summarise(input),
    path: repoFile(input) || null,
    result: null,
    durationMs: null,
    line,
    parentId,
    activity: [],
    subagent: null,
  };
}

/** A tool result's text: a string, or its blocks. */
function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isObject)
    .map((block) => (block.type === "text" ? textValue(block.text) : `[${String(block.type)}]`))
    .join("\n");
}

function parseJsonObject(rawLine) {
  try {
    const parsed = JSON.parse(rawLine);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeTranscriptProvider(provider) {
  return provider === "agy" ? "agy" : "claude";
}

export function splitCommittedLines(text) {
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline === -1) return { committed: "", tail: text };
  return { committed: text.slice(0, lastNewline + 1), tail: text.slice(lastNewline + 1) };
}

/**
 * Apply one parsed Claude stream-json line against a copy-on-write store (committed or overlay).
 */
function applyClaudeLine(store, index, line) {
  const timestamp = stringOrNull(line.timestamp);
  if (timestamp && !Number.isNaN(Date.parse(timestamp))) store.setTime(index, Date.parse(timestamp));
  const parentId = stringOrNull(line.parent_tool_use_id) || null;
  const message = isObject(line.message) ? line.message : null;
  if (line.type === "system" && stringOrNull(line.model)) store.addModel(line.model);
  if (line.type === "assistant" && stringOrNull(message?.model)) store.addModel(message.model);

  if (line.type === "assistant" && message && Array.isArray(message.content)) {
    const turn = stringOrNull(message.id) ?? `line-${index}`;
    for (const block of message.content.filter(isObject)) {
      if (block.type === "text" && stringOrNull(block.text)) {
        const target = store.ensureContainer(parentId);
        const last = target.container.at(-1);
        if (last?.kind === "message" && store.getTurn(last) === turn) {
          const writableMessage = store.ensureMessage(target.container, target.container.length - 1, last, turn);
          writableMessage.text += `\n\n${block.text}`;
        } else {
          const created = {
            kind: "message",
            id: `${turn}@${index}`,
            text: block.text,
            line: index,
            parentId,
          };
          store.markWritable(created);
          store.setTurn(created, turn);
          target.container.push(created);
          store.markParentSubagent(target.parentCall);
        }
      } else if (block.type === "tool_use" && stringOrNull(block.id)) {
        const target = store.ensureContainer(parentId);
        const call = newToolCall(
          block.id,
          stringOrNull(block.name) || "tool",
          isObject(block.input) ? block.input : {},
          index,
          parentId,
        );
        if (SUBAGENT_TOOLS.has(call.name)) {
          call.subagent = {
            type: textValue(call.input.subagent_type) || "subagent",
            description: textValue(call.input.description),
          };
        }
        store.markWritable(call);
        store.markWritable(call.activity);
        const position = target.container.length;
        target.container.push(call);
        store.setCall(call.id, call, target.actualParentId, position);
        store.markParentSubagent(target.parentCall);
      }
    }
  } else if (line.type === "user" && message && Array.isArray(message.content)) {
    for (const block of message.content.filter(isObject)) {
      if (block.type !== "tool_result") continue;
      const call = store.ensureCall(textValue(block.tool_use_id));
      if (!call) continue;
      const output = isObject(line.tool_use_result) ? line.tool_use_result : null;
      call.result = { text: resultText(block.content), isError: block.is_error === true, output, line: index };
      const started = store.getTime(call.line);
      const ended = store.getTime(index);
      call.durationMs =
        finiteNumber(output?.durationMs) ??
        finiteNumber(output?.totalDurationMs) ??
        (started !== undefined && ended !== undefined ? ended - started : null);
    }
  } else if (line.type === "result") {
    if (isObject(line.modelUsage)) {
      for (const modelName of Object.keys(line.modelUsage)) store.addModel(modelName);
    }
    store.ensureEvents().push({
      kind: "finish",
      subtype: stringOrNull(line.subtype),
      isError: line.is_error === true,
      text: stringOrNull(line.result),
      turns: finiteNumber(line.num_turns),
      durationMs: finiteNumber(line.duration_ms),
      costUsd: finiteNumber(line.total_cost_usd),
      line: index,
    });
  }
}

function createClaudeParser() {
  let events = [];
  const calls = new Map();
  const callLocations = new Map();
  const times = new Map();
  const turnOf = new WeakMap();
  const modelSet = new Set();
  let models = [];
  let lineCount = 0;

  function makeCommittedStore() {
    const writable = new Set();
    let modelsDirty = false;

    const ensureEvents = () => {
      if (!writable.has(events)) {
        events = events.slice();
        writable.add(events);
      }
      return events;
    };

    const ensureCall = (callId) => {
      const current = calls.get(callId);
      if (!current) return null;
      if (writable.has(current)) return current;
      const cloned = { ...current, activity: current.activity.slice() };
      writable.add(cloned);
      writable.add(cloned.activity);
      calls.set(callId, cloned);
      const location = callLocations.get(callId);
      if (location) {
        if (location.parentId !== null) {
          const parent = ensureCall(location.parentId);
          if (parent) parent.activity[location.index] = cloned;
        } else {
          ensureEvents()[location.index] = cloned;
        }
      }
      return cloned;
    };

    return {
      markWritable(item) {
        writable.add(item);
      },
      ensureEvents,
      ensureCall,
      ensureContainer(parentId) {
        if (parentId !== null && calls.has(parentId)) {
          const parentCall = ensureCall(parentId);
          return { container: parentCall.activity, actualParentId: parentId, parentCall };
        }
        return { container: ensureEvents(), actualParentId: null, parentCall: null };
      },
      ensureMessage(container, position, current, turn) {
        if (writable.has(current)) return current;
        const cloned = { ...current };
        writable.add(cloned);
        turnOf.set(cloned, turn);
        container[position] = cloned;
        return cloned;
      },
      setCall(callId, call, parentId, index) {
        calls.set(callId, call);
        callLocations.set(callId, { parentId, index });
      },
      markParentSubagent(parentCall) {
        if (parentCall && parentCall.subagent === null) {
          parentCall.subagent = {
            type: textValue(parentCall.input.subagent_type) || "subagent",
            description: textValue(parentCall.input.description),
          };
        }
      },
      getTurn(message) {
        return turnOf.get(message);
      },
      setTurn(message, turn) {
        turnOf.set(message, turn);
      },
      getTime(lineIndex) {
        return times.get(lineIndex);
      },
      setTime(lineIndex, value) {
        times.set(lineIndex, value);
      },
      addModel(modelName) {
        if (!modelSet.has(modelName)) {
          modelSet.add(modelName);
          modelsDirty = true;
        }
      },
      finish() {
        if (modelsDirty) models = [...modelSet].sort(codepointCompare);
      },
    };
  }

  function makeOverlayStore() {
    const writable = new Set();
    let overlayEvents = null;
    const overlayCalls = new Map();
    const overlayLocations = new Map();
    const overlayTimes = new Map();
    const overlayTurnOf = new WeakMap();
    let overlayModelSet = null;

    const getCall = (callId) => (overlayCalls.has(callId) ? overlayCalls.get(callId) : calls.get(callId));
    const getLocation = (callId) =>
      overlayLocations.has(callId) ? overlayLocations.get(callId) : callLocations.get(callId);

    const ensureEvents = () => {
      if (overlayEvents === null) {
        overlayEvents = events.slice();
        writable.add(overlayEvents);
      }
      return overlayEvents;
    };

    const ensureCall = (callId) => {
      const current = getCall(callId);
      if (!current) return null;
      if (writable.has(current)) return current;
      const cloned = { ...current, activity: current.activity.slice() };
      writable.add(cloned);
      writable.add(cloned.activity);
      overlayCalls.set(callId, cloned);
      const location = getLocation(callId);
      if (location) {
        if (location.parentId !== null) {
          const parent = ensureCall(location.parentId);
          if (parent) parent.activity[location.index] = cloned;
        } else {
          ensureEvents()[location.index] = cloned;
        }
      }
      return cloned;
    };

    return {
      markWritable(item) {
        writable.add(item);
      },
      ensureEvents,
      ensureCall,
      ensureContainer(parentId) {
        if (parentId !== null && getCall(parentId)) {
          const parentCall = ensureCall(parentId);
          return { container: parentCall.activity, actualParentId: parentId, parentCall };
        }
        return { container: ensureEvents(), actualParentId: null, parentCall: null };
      },
      ensureMessage(container, position, current, turn) {
        if (writable.has(current)) return current;
        const cloned = { ...current };
        writable.add(cloned);
        overlayTurnOf.set(cloned, turn);
        container[position] = cloned;
        return cloned;
      },
      setCall(callId, call, parentId, index) {
        overlayCalls.set(callId, call);
        overlayLocations.set(callId, { parentId, index });
      },
      markParentSubagent(parentCall) {
        if (parentCall && parentCall.subagent === null) {
          parentCall.subagent = {
            type: textValue(parentCall.input.subagent_type) || "subagent",
            description: textValue(parentCall.input.description),
          };
        }
      },
      getTurn(message) {
        return overlayTurnOf.get(message) ?? turnOf.get(message);
      },
      setTurn(message, turn) {
        overlayTurnOf.set(message, turn);
      },
      getTime(lineIndex) {
        return overlayTimes.has(lineIndex) ? overlayTimes.get(lineIndex) : times.get(lineIndex);
      },
      setTime(lineIndex, value) {
        overlayTimes.set(lineIndex, value);
      },
      addModel(modelName) {
        if (!modelSet.has(modelName) && !(overlayModelSet && overlayModelSet.has(modelName))) {
          if (overlayModelSet === null) overlayModelSet = new Set(modelSet);
          overlayModelSet.add(modelName);
        }
      },
      result() {
        return {
          events: overlayEvents ?? events,
          lineCount: lineCount + 1,
          models: overlayModelSet ? [...overlayModelSet].sort(codepointCompare) : models,
        };
      },
    };
  }

  return {
    provider: "claude",
    feedCommitted(chunk) {
      if (chunk === "") return false;
      const parts = chunk.split("\n");
      if (parts.at(-1) === "") parts.pop();
      if (parts.length === 0) return false;
      const store = makeCommittedStore();
      for (const rawLine of parts) {
        const parsed = parseJsonObject(rawLine);
        if (parsed !== null) applyClaudeLine(store, lineCount, parsed);
        lineCount++;
      }
      store.finish();
      return true;
    },
    snapshot(tail = "") {
      if (tail === "") return { events, lineCount, models };
      const parsed = parseJsonObject(tail);
      if (parsed === null) return { events, lineCount: lineCount + 1, models };
      const store = makeOverlayStore();
      applyClaudeLine(store, lineCount, parsed);
      return store.result();
    },
  };
}

/**
 * Apply one parsed agy stream-json line against a copy-on-write store (committed or overlay).
 */
function applyAgyLine(store, index, line) {
  if (line.event === "init") {
    const conversation = textValue(line.conversation_id);
    if (!store.hasSubagentKey(conversation)) store.incrementSession();
    if (isObject(line.init) && stringOrNull(line.init.model)) store.addModel(line.init.model);
  } else if (line.event === "result" && isObject(line.result)) {
    const parentKey = store.getSubagentKey(textValue(line.conversation_id));
    const parentCall = parentKey !== undefined ? store.ensureCall(parentKey) : null;
    const container = parentCall ? parentCall.activity : store.ensureEvents();
    container.push({
      kind: "finish",
      subtype: stringOrNull(line.result.status),
      isError: line.result.status === "ERROR",
      text: stringOrNull(line.result.response) || stringOrNull(line.result.error) || null,
      turns: finiteNumber(line.result.num_turns),
      durationMs: msFromSeconds(line.result.duration_seconds),
      costUsd: null,
      line: index,
    });
    if (!parentCall) store.incrementSession();
  } else if (line.event === "step_update" && isObject(line.step_update)) {
    const update = line.step_update;
    const conversation = stringOrNull(update.conversation_id) ?? textValue(line.conversation_id);
    const key = `${store.getSession()}:${conversation}:${String(update.step_index)}`;
    const parentKey = store.getSubagentKey(conversation) ?? null;
    const info = isObject(update.tool_info) ? update.tool_info : null;
    const started =
      isObject(update.subagent_info) && Array.isArray(update.subagent_info.subagents)
        ? update.subagent_info.subagents.filter(isObject)
        : [];
    if (update.step_type === "agent_response") {
      const delta = stringOrNull(update.text_delta);
      if (!delta) return;
      const existing = store.ensureMessage(key);
      if (existing) {
        existing.text += delta;
      } else {
        const target = store.ensureContainer(parentKey);
        const created = {
          kind: "message",
          id: key,
          text: delta,
          line: index,
          parentId: target.parentCall?.id ?? null,
        };
        store.markWritable(created);
        const position = target.container.length;
        target.container.push(created);
        store.setMessage(key, created, target.actualParentKey, position);
      }
    } else if (
      update.step_type === "tool" ||
      update.step_type === "subagent" ||
      info ||
      stringOrNull(update.tool_name) ||
      started.length > 0
    ) {
      let call = store.ensureCall(key);
      if (!call) {
        const target = store.ensureContainer(parentKey);
        call = newToolCall(key, "tool", {}, index, target.parentCall?.id ?? null);
        store.markWritable(call);
        store.markWritable(call.activity);
        const position = target.container.length;
        target.container.push(call);
        store.setCall(key, call, target.actualParentKey, position);
      }
      call.name =
        stringOrNull(info?.name) ||
        stringOrNull(update.tool_name) ||
        (update.step_type === "subagent" ? "subagent" : call.name);
      if (isObject(info?.parameters)) call.input = info.parameters;
      if (started.length > 0 || update.step_type === "subagent") {
        const first = started[0];
        call.subagent = {
          type: textValue(first?.type_name) || call.subagent?.type || "subagent",
          description: firstLine(textValue(first?.initial_prompt)) || call.subagent?.description || "",
        };
        if (Object.keys(call.input).length === 0 && call.subagent.description)
          call.input = { description: call.subagent.description };
        for (const subagent of started) {
          if (stringOrNull(subagent.conversation_id)) store.setSubagentKey(subagent.conversation_id, key);
        }
      }
      call.summary = summarise(call.input);
      call.path = repoFile(call.input) || null;
      if (update.state === "DONE" || update.state === "ERROR") {
        const errorInfo = isObject(info?.error) ? info.error : null;
        call.result = {
          text: [stringOrNull(errorInfo?.message), stringOrNull(info?.output)].filter(Boolean).join("\n"),
          isError: update.state === "ERROR" || errorInfo !== null,
          output: info,
          line: index,
        };
        call.durationMs = msFromSeconds(update.duration_seconds);
      }
    }
  }
}

function createAgyParser() {
  let events = [];
  const calls = new Map();
  const callLocations = new Map();
  const messages = new Map();
  const messageLocations = new Map();
  const subagentKeys = new Map();
  let session = 0;
  const modelSet = new Set();
  let models = [];
  let lineCount = 0;

  function makeCommittedStore() {
    const writable = new Set();
    let modelsDirty = false;

    const ensureEvents = () => {
      if (!writable.has(events)) {
        events = events.slice();
        writable.add(events);
      }
      return events;
    };

    const ensureCall = (callKey) => {
      const current = calls.get(callKey);
      if (!current) return null;
      if (writable.has(current)) return current;
      const cloned = { ...current, activity: current.activity.slice() };
      writable.add(cloned);
      writable.add(cloned.activity);
      calls.set(callKey, cloned);
      const location = callLocations.get(callKey);
      if (location) {
        if (location.parentKey !== null) {
          const parent = ensureCall(location.parentKey);
          if (parent) parent.activity[location.index] = cloned;
        } else {
          ensureEvents()[location.index] = cloned;
        }
      }
      return cloned;
    };

    const ensureMessage = (messageKey) => {
      const current = messages.get(messageKey);
      if (!current) return null;
      if (writable.has(current)) return current;
      const cloned = { ...current };
      writable.add(cloned);
      messages.set(messageKey, cloned);
      const location = messageLocations.get(messageKey);
      if (location) {
        if (location.parentKey !== null) {
          const parent = ensureCall(location.parentKey);
          if (parent) parent.activity[location.index] = cloned;
        } else {
          ensureEvents()[location.index] = cloned;
        }
      }
      return cloned;
    };

    return {
      markWritable(item) {
        writable.add(item);
      },
      ensureEvents,
      ensureCall,
      ensureMessage,
      ensureContainer(parentKey) {
        if (parentKey !== null && calls.has(parentKey)) {
          const parentCall = ensureCall(parentKey);
          return { container: parentCall.activity, actualParentKey: parentKey, parentCall };
        }
        return { container: ensureEvents(), actualParentKey: null, parentCall: null };
      },
      setCall(callKey, call, parentKey, index) {
        calls.set(callKey, call);
        callLocations.set(callKey, { parentKey, index });
      },
      setMessage(messageKey, message, parentKey, index) {
        messages.set(messageKey, message);
        messageLocations.set(messageKey, { parentKey, index });
      },
      hasSubagentKey(conversation) {
        return subagentKeys.has(conversation);
      },
      getSubagentKey(conversation) {
        return subagentKeys.get(conversation);
      },
      setSubagentKey(conversation, callKey) {
        subagentKeys.set(conversation, callKey);
      },
      getSession() {
        return session;
      },
      incrementSession() {
        session++;
      },
      addModel(modelName) {
        if (!modelSet.has(modelName)) {
          modelSet.add(modelName);
          modelsDirty = true;
        }
      },
      finish() {
        if (modelsDirty) models = [...modelSet].sort(codepointCompare);
      },
    };
  }

  function makeOverlayStore() {
    const writable = new Set();
    let overlayEvents = null;
    const overlayCalls = new Map();
    const overlayCallLocations = new Map();
    const overlayMessages = new Map();
    const overlayMessageLocations = new Map();
    const overlaySubagentKeys = new Map();
    let overlaySession = session;
    let overlayModelSet = null;

    const getCall = (callKey) => (overlayCalls.has(callKey) ? overlayCalls.get(callKey) : calls.get(callKey));
    const getCallLocation = (callKey) =>
      overlayCallLocations.has(callKey) ? overlayCallLocations.get(callKey) : callLocations.get(callKey);
    const getMessage = (messageKey) =>
      overlayMessages.has(messageKey) ? overlayMessages.get(messageKey) : messages.get(messageKey);
    const getMessageLocation = (messageKey) =>
      overlayMessageLocations.has(messageKey)
        ? overlayMessageLocations.get(messageKey)
        : messageLocations.get(messageKey);

    const ensureEvents = () => {
      if (overlayEvents === null) {
        overlayEvents = events.slice();
        writable.add(overlayEvents);
      }
      return overlayEvents;
    };

    const ensureCall = (callKey) => {
      const current = getCall(callKey);
      if (!current) return null;
      if (writable.has(current)) return current;
      const cloned = { ...current, activity: current.activity.slice() };
      writable.add(cloned);
      writable.add(cloned.activity);
      overlayCalls.set(callKey, cloned);
      const location = getCallLocation(callKey);
      if (location) {
        if (location.parentKey !== null) {
          const parent = ensureCall(location.parentKey);
          if (parent) parent.activity[location.index] = cloned;
        } else {
          ensureEvents()[location.index] = cloned;
        }
      }
      return cloned;
    };

    const ensureMessage = (messageKey) => {
      const current = getMessage(messageKey);
      if (!current) return null;
      if (writable.has(current)) return current;
      const cloned = { ...current };
      writable.add(cloned);
      overlayMessages.set(messageKey, cloned);
      const location = getMessageLocation(messageKey);
      if (location) {
        if (location.parentKey !== null) {
          const parent = ensureCall(location.parentKey);
          if (parent) parent.activity[location.index] = cloned;
        } else {
          ensureEvents()[location.index] = cloned;
        }
      }
      return cloned;
    };

    return {
      markWritable(item) {
        writable.add(item);
      },
      ensureEvents,
      ensureCall,
      ensureMessage,
      ensureContainer(parentKey) {
        if (parentKey !== null && getCall(parentKey)) {
          const parentCall = ensureCall(parentKey);
          return { container: parentCall.activity, actualParentKey: parentKey, parentCall };
        }
        return { container: ensureEvents(), actualParentKey: null, parentCall: null };
      },
      setCall(callKey, call, parentKey, index) {
        overlayCalls.set(callKey, call);
        overlayCallLocations.set(callKey, { parentKey, index });
      },
      setMessage(messageKey, message, parentKey, index) {
        overlayMessages.set(messageKey, message);
        overlayMessageLocations.set(messageKey, { parentKey, index });
      },
      hasSubagentKey(conversation) {
        return overlaySubagentKeys.has(conversation) || subagentKeys.has(conversation);
      },
      getSubagentKey(conversation) {
        return overlaySubagentKeys.has(conversation)
          ? overlaySubagentKeys.get(conversation)
          : subagentKeys.get(conversation);
      },
      setSubagentKey(conversation, callKey) {
        overlaySubagentKeys.set(conversation, callKey);
      },
      getSession() {
        return overlaySession;
      },
      incrementSession() {
        overlaySession++;
      },
      addModel(modelName) {
        if (!modelSet.has(modelName) && !(overlayModelSet && overlayModelSet.has(modelName))) {
          if (overlayModelSet === null) overlayModelSet = new Set(modelSet);
          overlayModelSet.add(modelName);
        }
      },
      result() {
        return {
          events: overlayEvents ?? events,
          lineCount: lineCount + 1,
          models: overlayModelSet ? [...overlayModelSet].sort(codepointCompare) : models,
        };
      },
    };
  }

  return {
    provider: "agy",
    feedCommitted(chunk) {
      if (chunk === "") return false;
      const parts = chunk.split("\n");
      if (parts.at(-1) === "") parts.pop();
      if (parts.length === 0) return false;
      const store = makeCommittedStore();
      for (const rawLine of parts) {
        const parsed = parseJsonObject(rawLine);
        if (parsed !== null) applyAgyLine(store, lineCount, parsed);
        lineCount++;
      }
      store.finish();
      return true;
    },
    snapshot(tail = "") {
      if (tail === "") return { events, lineCount, models };
      const parsed = parseJsonObject(tail);
      if (parsed === null) return { events, lineCount: lineCount + 1, models };
      const store = makeOverlayStore();
      applyAgyLine(store, lineCount, parsed);
      return store.result();
    },
  };
}

export function createTranscriptParser(provider) {
  return normalizeTranscriptProvider(provider) === "agy" ? createAgyParser() : createClaudeParser();
}

export function parseTranscript(provider, stored) {
  const parser = createTranscriptParser(provider);
  const { committed, tail } = splitCommittedLines(stored);
  if (committed !== "") parser.feedCommitted(committed);
  return parser.snapshot(tail);
}

const DEFAULT_MAX_SESSIONS = 20;

export function createTranscriptClient(maxSessions = DEFAULT_MAX_SESSIONS) {
  const sessions = new Map();
  const sequences = new Map();

  function touchSession(key, entry) {
    sessions.delete(key);
    sessions.set(key, entry);
    if (sessions.size > maxSessions) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) sessions.delete(oldestKey);
    }
  }

  async function runFetch(runId, tryId, fetcher, options, attempt) {
    const key = `${runId}\0${tryId}`;
    const existing = sessions.get(key);
    const sentCursor = existing?.cursor ?? null;
    const requestSeq = (sequences.get(key) ?? 0) + 1;
    sequences.set(key, requestSeq);

    const reply = await fetcher(runId, tryId, sentCursor, options?.signal);
    const current = sessions.get(key);
    if (current && requestSeq < current.appliedSeq) {
      return current.snapshot;
    }

    const body = reply.body;
    if (body && body.mode === "delta") {
      if (!current || current.cursor !== sentCursor) {
        if (attempt < 2) return runFetch(runId, tryId, fetcher, options, attempt + 1);
        if (current) return current.snapshot;
        return runFetch(runId, tryId, fetcher, options, attempt + 1);
      }
      const transcriptChanged =
        body.transcriptAppend !== "" ||
        body.transcriptTail !== current.transcriptTail ||
        body.hasTranscript !== current.hasTranscript;
      const stderrChanged =
        body.stderrAppend !== "" || body.stderrTail !== current.stderrTail || body.hasStderr !== current.hasStderr;

      current.cursor = body.cursor;
      current.appliedSeq = requestSeq;
      touchSession(key, current);

      if (!transcriptChanged && !stderrChanged) {
        return current.snapshot;
      }

      let transcript = current.snapshot.transcript;
      let events = current.snapshot.events;
      let lineCount = current.snapshot.lineCount;
      if (transcriptChanged) {
        const provider = normalizeTranscriptProvider(body.provider);
        if (!current.parser || current.parser.provider !== provider) {
          current.parser = createTranscriptParser(provider);
          if (current.committedTranscript !== "") current.parser.feedCommitted(current.committedTranscript);
        }
        if (body.transcriptAppend !== "") {
          current.committedTranscript += body.transcriptAppend;
          current.parser.feedCommitted(body.transcriptAppend);
        }
        current.transcriptTail = body.transcriptTail;
        current.hasTranscript = body.hasTranscript;
        if (current.hasTranscript) {
          const parsed = current.parser.snapshot(current.transcriptTail);
          transcript = current.committedTranscript + current.transcriptTail;
          events = parsed.events;
          lineCount = parsed.lineCount;
        } else {
          transcript = null;
          events = [];
          lineCount = 0;
        }
      }

      let stderr = current.snapshot.stderr;
      if (stderrChanged) {
        if (body.stderrAppend !== "") current.committedStderr += body.stderrAppend;
        current.stderrTail = body.stderrTail;
        current.hasStderr = body.hasStderr;
        stderr = current.hasStderr ? current.committedStderr + current.stderrTail : null;
      }

      current.snapshot = { transcript, stderr, events, lineCount };
      return current.snapshot;
    }

    const isFullEnvelope = body && body.mode === "full";
    const nextCursor = isFullEnvelope ? body.cursor : reply.cursor;
    const provider = normalizeTranscriptProvider(isFullEnvelope ? body.provider : reply.provider);
    const fullSnapshot = {
      transcript: body.transcript,
      stderr: body.stderr,
      events: body.events,
      lineCount: body.lineCount,
    };

    if (!nextCursor) {
      sessions.delete(key);
      return fullSnapshot;
    }

    const hasTranscript = fullSnapshot.transcript !== null;
    const transcriptParts = hasTranscript ? splitCommittedLines(fullSnapshot.transcript) : { committed: "", tail: "" };
    const hasStderr = fullSnapshot.stderr !== null;
    const stderrParts = hasStderr ? splitCommittedLines(fullSnapshot.stderr) : { committed: "", tail: "" };

    let parser = null;
    let snapshot = fullSnapshot;
    if (options?.keepParser !== false && hasTranscript) {
      parser = createTranscriptParser(provider);
      if (transcriptParts.committed !== "") parser.feedCommitted(transcriptParts.committed);
      const parsed = parser.snapshot(transcriptParts.tail);
      snapshot = {
        transcript: fullSnapshot.transcript,
        stderr: fullSnapshot.stderr,
        events: parsed.events,
        lineCount: parsed.lineCount,
      };
    }

    touchSession(key, {
      cursor: nextCursor,
      provider,
      parser,
      committedTranscript: transcriptParts.committed,
      transcriptTail: transcriptParts.tail,
      hasTranscript,
      committedStderr: stderrParts.committed,
      stderrTail: stderrParts.tail,
      hasStderr,
      snapshot,
      appliedSeq: requestSeq,
    });
    return snapshot;
  }

  return {
    fetch(runId, tryId, fetcher, options) {
      return runFetch(runId, tryId, fetcher, options, 0);
    },
    cursorOf(runId, tryId) {
      return sessions.get(`${runId}\0${tryId}`)?.cursor ?? null;
    },
    clear() {
      sessions.clear();
      sequences.clear();
    },
  };
}
