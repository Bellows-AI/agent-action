// src/main.ts
import { appendFileSync, readFileSync } from "node:fs";

// src/board.ts
var NO_RESPONSE_STATUS = 0;
var MALFORMED_RESPONSE_CODE = "MALFORMED_RESPONSE";
var MAX_RETRIES = 3;
var BACKOFF_START_MS = 250;
var BACKOFF_MAX_MS = 5e3;
var ATTEMPT_TIMEOUT_MS = 3e4;
var RETRYABLE = [408, 429, 502, 503, 504];
var RETRY_AFTER_STATUSES = [429, 503];
var PREVIEW_CHARS = 200;
var USER_AGENT = "bellows-agent-action";
var realClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  })
};
var BoardError = class extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "BoardError";
  }
  status;
  code;
};
function isNoVerdict(error) {
  if (error.status === NO_RESPONSE_STATUS) return true;
  if (error.code !== null) return false;
  return RETRYABLE.includes(error.status) || error.status >= 500;
}
function describeFailure(error) {
  const tag = error.code ? ` [${error.code}]` : "";
  switch (error.status) {
    case 401:
      return `the board rejected the token (401): check the agt_ token and that it belongs to this agent${tag}`;
    case 403:
      return `the token may not invoke this agent (403)${tag}`;
    case 404:
      return `agent or invocation not found (404): check board-url and agent${tag}`;
    case 409:
      return error.code === "DEDUPE_KEY_REUSED" ? `the board refused a changed payload for this dedupe key (409): change dedupe-key or the input${tag}` : `the board refused the invocation (409): ${error.message}${tag}`;
    case 400:
    case 422:
      return `the board refused the input (${error.status}): ${error.message}${tag}`;
    default:
      return `${error.message}${error.status === NO_RESPONSE_STATUS ? "" : ` (${error.status})`}${tag}`;
  }
}
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function parseJson(text2) {
  try {
    return JSON.parse(text2);
  } catch {
    return void 0;
  }
}
function refusalFrom(path, status, contentType, text2) {
  const line = `${path} answered ${status}`;
  const parsed = parseJson(text2);
  if (isRecord(parsed) && typeof parsed.error === "string") {
    return new BoardError(parsed.error, status, typeof parsed.code === "string" ? parsed.code : null);
  }
  const code = isRecord(parsed) && typeof parsed.code === "string" ? parsed.code : null;
  const html = contentType.includes("html") || /^\s*</.test(text2);
  const preview = text2.trim().slice(0, PREVIEW_CHARS);
  return new BoardError(html || preview === "" || parsed !== void 0 ? line : `${line}: ${preview}`, status, code);
}
function retryAfterMs(value) {
  if (value === null) return null;
  const seconds = Number(value);
  if (value.trim() !== "" && Number.isFinite(seconds) && seconds >= 0) return seconds * 1e3;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}
var malformed = (what, status) => new BoardError(`the board answered ${status} ${what}`, status, MALFORMED_RESPONSE_CODE);
var retryAfterOf = /* @__PURE__ */ new WeakMap();
function createBoard(options) {
  const { url, token, clock } = options;
  async function attempt(method, path, body, signal) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), ATTEMPT_TIMEOUT_MS);
    const signals = [timeout.signal, options.signal, signal].filter((s) => s !== void 0);
    let response;
    let text2;
    try {
      response = await options.fetch(`${url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": USER_AGENT
        },
        ...body === void 0 ? {} : { body },
        signal: AbortSignal.any(signals)
      });
      text2 = await response.text();
    } catch (error) {
      const reason = timeout.signal.aborted ? "timed out" : error.message;
      throw new BoardError(
        `cannot reach ${url}: ${reason}; the request may have been applied`,
        NO_RESPONSE_STATUS,
        null
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const refusal = refusalFrom(path, response.status, response.headers.get("content-type") ?? "", text2);
      const advice = response.headers.get("retry-after");
      if (advice !== null) retryAfterOf.set(refusal, advice);
      throw refusal;
    }
    return { status: response.status, payload: parseJson(text2) };
  }
  async function request(method, path, body, signal) {
    const encoded = body === void 0 ? void 0 : JSON.stringify(body);
    for (let tries = 0; ; tries++) {
      try {
        return await attempt(method, path, encoded, signal);
      } catch (error) {
        const retryable = error instanceof BoardError && (error.status === NO_RESPONSE_STATUS || RETRYABLE.includes(error.status));
        const stop = AbortSignal.any([options.signal, signal].filter((s) => s !== void 0));
        const stopped = stop.aborted;
        if (!retryable || stopped || tries >= MAX_RETRIES) throw error;
        const advised = RETRY_AFTER_STATUSES.includes(error.status) ? retryAfterMs(retryAfterOf.get(error) ?? null) : null;
        await clock.sleep(advised ?? Math.min(BACKOFF_START_MS * 2 ** tries, BACKOFF_MAX_MS), stop);
        if (stop.aborted) throw error;
      }
    }
  }
  return {
    async invoke(agent, body) {
      const { status, payload } = await request("POST", `/api/agents/${encodeURIComponent(agent)}/invoke`, body);
      if (!isRecord(payload) || typeof payload.invocation_id !== "string" || typeof payload.task_id !== "string") {
        throw malformed("without an invocation_id and a task_id", status);
      }
      if (payload.url !== void 0 && payload.url !== null && typeof payload.url !== "string") {
        throw malformed("with a url that is not a string", status);
      }
      return {
        invocationId: payload.invocation_id,
        taskId: payload.task_id,
        url: payload.url ?? null,
        replayed: status === 200 || payload.replayed === true,
        ignoredKeys: Array.isArray(payload.ignored_keys) ? payload.ignored_keys.filter((key) => typeof key === "string") : []
      };
    },
    async getInvocation(agent, invocationId, signal) {
      const path = `/api/agents/${encodeURIComponent(agent)}/invocations/${encodeURIComponent(invocationId)}`;
      const { status, payload } = await request("GET", path, void 0, signal);
      if (!isRecord(payload) || typeof payload.status !== "string") {
        throw malformed("without a status", status);
      }
      return {
        status: payload.status,
        taskId: typeof payload.task_id === "string" ? payload.task_id : null,
        summary: typeof payload.summary === "string" ? payload.summary : "",
        prUrl: typeof payload.pr_url === "string" ? payload.pr_url : null
      };
    }
  };
}

// src/inputs.ts
import { createHash } from "node:crypto";
var UsageError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
};
var FAIL_ON_STATUSES = ["failed", "blocked", "question", "canceled"];
var DEFAULT_TIMEOUT_SECONDS = 3600;
var MAX_TIMEOUT_SECONDS = 21600;
var MAX_DEDUPE_KEY = 256;
var AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
var CONTROL = new RegExp("\\p{Cc}", "u");
var LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
var REPLY_MODES = ["auto", "none", "pr", "issue"];
var read = (env, name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
function boardUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError("board-url must be an absolute URL");
  }
  const loopback = url.protocol === "http:" && LOOPBACK.includes(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new UsageError("board-url must be https (http is accepted only for localhost)");
  }
  return value.replace(/\/+$/, "");
}
function jsonObject(value) {
  if (value === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new UsageError(`input is not valid JSON: ${error.message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError("input must be a JSON object");
  }
  return parsed;
}
function failOn(env) {
  const raw = env["INPUT_FAIL-ON"];
  if (raw === void 0) return new Set(FAIL_ON_STATUSES);
  const names = raw.split(",").map((name) => name.trim()).filter(Boolean);
  for (const name of names) {
    if (!FAIL_ON_STATUSES.includes(name)) {
      throw new UsageError(`fail-on accepts ${FAIL_ON_STATUSES.join(", ")}; got ${name}`);
    }
  }
  return new Set(names);
}
function defaultDedupeKey(env, matrix) {
  if (!env.GITHUB_RUN_ID || !env.GITHUB_RUN_ATTEMPT) {
    throw new UsageError("GITHUB_RUN_ID is not set; dedupe-key is required outside GitHub Actions");
  }
  const base = [env.GITHUB_REPOSITORY, env.GITHUB_WORKFLOW, env.GITHUB_JOB, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT].map((part) => part ?? "").join("/");
  const composed = matrix ? `${base}/${createHash("sha256").update(matrix).digest("hex").slice(0, 12)}` : base;
  return composed.length > MAX_DEDUPE_KEY || CONTROL.test(composed) ? `sha256:${createHash("sha256").update(composed).digest("hex")}` : composed;
}
function readInputs(env) {
  const token = read(env, "token");
  if (token === "") {
    throw new UsageError(
      "token is empty; secrets are not passed to workflows triggered by pull requests from forks"
    );
  }
  const agent = read(env, "agent");
  if (agent === "") throw new UsageError("agent is required");
  if (!AGENT_ID.test(agent)) throw new UsageError("agent must be the agent's id (a uuid), not its slug");
  const url = boardUrl(read(env, "board-url"));
  const input = jsonObject(read(env, "input"));
  const repo = read(env, "repo");
  if (repo !== "" && !REPO.test(repo)) throw new UsageError("repo must be owner/name");
  const baseBranch = read(env, "base-branch");
  const reply = read(env, "reply") || "auto";
  if (!REPLY_MODES.includes(reply)) throw new UsageError("reply must be auto, none, pr or issue");
  const wait = read(env, "wait");
  if (wait !== "" && wait !== "true" && wait !== "false") throw new UsageError("wait must be true or false");
  const timeout = read(env, "timeout");
  const timeoutSeconds = timeout === "" ? DEFAULT_TIMEOUT_SECONDS : Number(timeout);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
    throw new UsageError(`timeout must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
  }
  const failing = failOn(env);
  const dedupeKey = read(env, "dedupe-key");
  if (dedupeKey.length > MAX_DEDUPE_KEY) throw new UsageError("dedupe-key must be at most 256 characters");
  if (CONTROL.test(dedupeKey)) throw new UsageError("dedupe-key must not contain control characters");
  return {
    boardUrl: url,
    agent,
    token,
    input,
    repo: repo || null,
    baseBranch: baseBranch || null,
    reply,
    wait: wait === "true",
    timeoutSeconds,
    failOn: failing,
    dedupeKey: dedupeKey || null,
    matrix: read(env, "matrix")
  };
}

// src/event.ts
var MAX_TEXT_CHARS = 4096;
var TRUNCATED = "\n[truncated]";
var GITHUB = "https://github.com";
var obj = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
var str = (value) => typeof value === "string" ? value : void 0;
var text = (value) => {
  const s = str(value);
  return s !== void 0 && s.length > MAX_TEXT_CHARS ? `${s.slice(0, MAX_TEXT_CHARS - TRUNCATED.length)}${TRUNCATED}` : s;
};
var drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== void 0));
var isPullRequestEvent = (name) => name === "pull_request" || name === "pull_request_target";
function eventTarget(eventName, payload) {
  if (isPullRequestEvent(eventName)) {
    const number = obj(payload.pull_request).number;
    return typeof number === "number" ? { kind: "pr", number } : null;
  }
  if (eventName === "issues" || eventName === "issue_comment") {
    const issue = obj(payload.issue);
    if (typeof issue.number !== "number") return null;
    return { kind: issue.pull_request === void 0 ? "issue" : "pr", number: issue.number };
  }
  return null;
}
function subject(eventName, payload, target) {
  if (isPullRequestEvent(eventName) && target) {
    const pr = obj(payload.pull_request);
    const head = obj(pr.head);
    return {
      "pr-number": target.number,
      "pr-title": text(pr.title),
      "pr-body": text(pr.body),
      "pr-url": str(pr.html_url),
      "base-ref": str(obj(pr.base).ref),
      "head-ref": str(head.ref),
      "head-sha": str(head.sha),
      "head-repo": str(obj(head.repo).full_name)
    };
  }
  if ((eventName === "issues" || eventName === "issue_comment") && target) {
    const issue = obj(payload.issue);
    const prefix = target.kind;
    const labels = Array.isArray(issue.labels) ? issue.labels.map((label) => str(obj(label).name)).filter((name) => name !== void 0) : void 0;
    const comment = obj(payload.comment);
    return {
      [`${prefix}-number`]: target.number,
      [`${prefix}-title`]: text(issue.title),
      [`${prefix}-body`]: text(issue.body),
      [`${prefix}-url`]: str(issue.html_url),
      ...prefix === "issue" ? { "issue-labels": labels } : {},
      ...eventName === "issue_comment" ? {
        "comment-id": comment.id,
        "comment-body": text(comment.body),
        "comment-author": str(obj(comment.user).login)
      } : {}
    };
  }
  if (eventName === "workflow_dispatch" && payload.inputs !== void 0) {
    return { "dispatch-inputs": obj(payload.inputs) };
  }
  return {};
}
function runUrl(env) {
  const repository = env.GITHUB_REPOSITORY;
  return repository && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL ?? GITHUB}/${repository}/actions/runs/${env.GITHUB_RUN_ID}` : void 0;
}
function sourceUrl(env) {
  const url = runUrl(env);
  if (!url?.startsWith(`${GITHUB}/`)) return null;
  return env.GITHUB_RUN_ATTEMPT ? `${url}/attempts/${env.GITHUB_RUN_ATTEMPT}` : url;
}
function defaultInput(eventName, payload, env) {
  const common = {
    repository: env.GITHUB_REPOSITORY,
    event: eventName,
    actor: env.GITHUB_ACTOR,
    ref: env.GITHUB_REF,
    sha: env.GITHUB_SHA,
    "run-url": runUrl(env)
  };
  return drop({ ...common, ...subject(eventName, payload, eventTarget(eventName, payload)) });
}
var mergeInput = (defaults, user) => ({ ...defaults, ...user });
function replyTarget(mode, eventName, payload, repository) {
  const target = eventTarget(eventName, payload);
  const kind = mode === "none" ? null : mode === "auto" ? target?.kind === "issue" ? "issue" : null : mode;
  if (kind === null) return null;
  if (target?.kind !== kind) {
    throw new UsageError(
      `reply: ${kind} needs a ${kind === "pr" ? "pull request" : "plain issue"} event, got ${eventName}`
    );
  }
  return { [kind === "pr" ? "github_pr" : "github_issue"]: `${repository}#${target.number}` };
}

// src/github-io.ts
import { randomUUID } from "node:crypto";
var escapeData = (value) => value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
var annotation = (level, message) => `::${level}::${escapeData(message)}`;
var maskLine = (value) => `::add-mask::${escapeData(value)}`;
var outputBlock = (name, value, delimiter = `ghadelimiter_${randomUUID()}`) => `${name}<<${delimiter}
${value}
${delimiter}
`;

// src/run.ts
var POLL_INTERVAL_MS = 1e4;
var TERMINAL = /* @__PURE__ */ new Set(["succeeded", "failed", "blocked", "question", "canceled"]);
var STATUS_INVOKED = "invoked";
var STATUS_TIMEOUT = "timeout";
var STATUS_INTERRUPTED = "interrupted";
var MASK = "***";
var PULL_REQUEST_TARGET_WARNING = "pull_request_target runs with secrets: never check out or run code from the pull request head in the same job";
var inconclusive = (error) => error instanceof BoardError && (isNoVerdict(error) || error.code === MALFORMED_RESPONSE_CODE || error.status >= 500 || error.status >= 400 && error.code === null);
async function waitFor(board, agent, id, o) {
  const deadline = o.clock.now() + o.timeoutSeconds * 1e3;
  let last = { status: "queued", summary: "" };
  for (; ; ) {
    if (o.signal.aborted) return { ...last, status: STATUS_INTERRUPTED };
    const remaining = deadline - o.clock.now();
    const cutoff = new AbortController();
    const timer = setTimeout(() => cutoff.abort(), Math.max(1, remaining));
    try {
      const invocation = await board.getInvocation(agent, id, cutoff.signal);
      last = { status: invocation.status, summary: invocation.summary };
      if (TERMINAL.has(invocation.status)) return last;
    } catch (error) {
      if (o.signal.aborted) return { ...last, status: STATUS_INTERRUPTED };
      if (cutoff.signal.aborted) return { ...last, status: STATUS_TIMEOUT };
      if (!inconclusive(error)) throw error;
      o.warn(`the board gave no answer; asking again: ${error.message}`);
    } finally {
      clearTimeout(timer);
    }
    const left = deadline - o.clock.now();
    if (left <= 0) return { ...last, status: STATUS_TIMEOUT };
    await o.clock.sleep(Math.min(POLL_INTERVAL_MS, left), o.signal);
  }
}
async function run(deps) {
  const { env } = deps;
  const token = (env.INPUT_TOKEN ?? "").trim();
  const scrub = (text2) => token === "" ? text2 : text2.split(token).join(MASK);
  const print = (level, message) => deps.write(annotation(level, scrub(message)));
  const append = (path, text2) => {
    if (path) deps.appendFile(path, scrub(text2));
  };
  const output = (name, value) => append(env.GITHUB_OUTPUT, outputBlock(name, value, deps.delimiter));
  try {
    if (token !== "") deps.write(maskLine(token));
    if (env.GITHUB_EVENT_NAME === "pull_request_target") print("warning", PULL_REQUEST_TARGET_WARNING);
    const inputs = readInputs(env);
    const eventName = env.GITHUB_EVENT_NAME ?? "";
    const payload = env.GITHUB_EVENT_PATH ? JSON.parse(deps.readFile(env.GITHUB_EVENT_PATH)) : {};
    const reply = replyTarget(inputs.reply, eventName, payload, env.GITHUB_REPOSITORY ?? "");
    const source = sourceUrl(env);
    const board = createBoard({
      url: inputs.boardUrl,
      token,
      fetch: deps.fetch,
      clock: deps.clock,
      signal: deps.signal
    });
    const invoked = await board.invoke(inputs.agent, {
      input: mergeInput(defaultInput(eventName, payload, env), inputs.input),
      dedupe_key: inputs.dedupeKey ?? defaultDedupeKey(env, inputs.matrix),
      ...inputs.repo ? { repo: inputs.repo } : {},
      ...inputs.baseBranch ? { base_branch: inputs.baseBranch } : {},
      ...reply ? { reply } : {},
      ...source ? { source_url: source } : {}
    });
    print(
      "notice",
      `invoked ${invoked.invocationId} (task ${invoked.taskId}${invoked.replayed ? ", replayed" : ""})`
    );
    output("invocation-id", invoked.invocationId);
    output("task-id", invoked.taskId);
    output("task-url", invoked.url ?? "");
    if (invoked.ignoredKeys.length > 0) {
      print(
        "notice",
        `the agent does not declare these input keys, the board ignored them: ${invoked.ignoredKeys.join(", ")}`
      );
    }
    if (!inputs.wait) {
      output("status", STATUS_INVOKED);
      output("summary", "");
      return 0;
    }
    const { status, summary } = await waitFor(board, inputs.agent, invoked.invocationId, {
      timeoutSeconds: inputs.timeoutSeconds,
      clock: deps.clock,
      signal: deps.signal,
      warn: (message) => print("warning", message)
    });
    output("status", status);
    output("summary", summary);
    append(
      env.GITHUB_STEP_SUMMARY,
      `### Bellows agent

- status: ${status}
${invoked.url ? `- task: ${invoked.url}
` : ""}
${summary}
`
    );
    const failing = inputs.failOn.has(status) || status === STATUS_TIMEOUT || status === STATUS_INTERRUPTED;
    const level = failing ? "error" : "notice";
    if (status === STATUS_TIMEOUT) {
      print(
        level,
        `the agent task did not settle within ${inputs.timeoutSeconds}s; it keeps running on the board`
      );
    } else if (status === STATUS_INTERRUPTED) {
      print(level, "interrupted; the agent task keeps running on the board");
    } else {
      print(level, `the agent task ended ${status}${summary ? `: ${summary}` : ""}`);
    }
    return failing ? 1 : 0;
  } catch (error) {
    if (error instanceof BoardError) print("error", describeFailure(error));
    else if (error instanceof UsageError) print("error", error.message);
    else print("error", `unexpected: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

// src/main.ts
var controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => controller.abort());
process.exitCode = await run({
  env: process.env,
  fetch: globalThis.fetch,
  clock: realClock,
  readFile: (path) => readFileSync(path, "utf8"),
  appendFile: (path, text2) => appendFileSync(path, text2),
  write: (line) => process.stdout.write(`${line}
`),
  signal: controller.signal
});
