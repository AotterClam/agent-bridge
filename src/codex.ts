import { nativePlan, validateNativeTools, type NativePlan, type NativeItem, type NativeRunner, type NativeTurn } from "./native-responses.js";
import type { ResponsesRequest } from "./responses.js";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  HOST_TOOL_INSTRUCTIONS,
  promptFor,
  selectedTools,
  type ChatRequest,
  type ChatRunner,
  type ChatTurn
} from "./protocol.js";
import {
  ownedChild,
  executableFingerprint,
  MAX_EDIT_IMAGES,
  MAX_IMAGE_BODY,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_URL_CHARS,
  readOwnedImage,
  validateImageBase64,
  type ImageCapabilities,
  type ImageRunner
} from "./images.js";
import {
  audioInputs,
  imageInputs,
  MAX_INPUT_BYTES,
  type InputCapabilities
} from "./inputs.js";

const exec = promisify(execFile);
const REASONING = new Set(["low", "medium", "high", "xhigh", "max"]);
const DEFAULT_CODEX_TURN_TIMEOUT_MS = 300_000;
const DEFAULT_CODEX_HANDSHAKE_TIMEOUT_MS = 60_000;
const CODEX_SHUTDOWN_GRACE_MS = 1_000;

type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string; data?: unknown };
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

/** Preserve app-server error metadata before crossing the runner boundary. */
export function codexError(value: unknown): Error {
  const error = record(value);
  const data = record(error.data);
  // Some runtimes put the upstream JSON error envelope in message instead.
  let envelope: Record<string, unknown> = {};
  if (typeof error.message === "string" && error.message.length <= 65_536) {
    try { envelope = record(JSON.parse(error.message)); } catch {}
  }
  const upstream = record(envelope.error);
  const info = error.codexErrorInfo ?? data.codexErrorInfo;
  const statuses: Record<string, number> = {
    badRequest: 400, contextWindowExceeded: 400, unauthorized: 401,
    usageLimitExceeded: 429, serverOverloaded: 503, internalServerError: 500
  };
  const detail = Object.values(record(info)).map(record).find((item) => item.httpStatusCode != null);
  const status = (typeof info === "string" ? statuses[info] : detail?.httpStatusCode)
    ?? envelope.status ?? (upstream.type === "invalid_request_error" ? 400 : undefined);
  return Object.assign(new Error(typeof upstream.message === "string" ? upstream.message
    : typeof error.message === "string" ? error.message : "Codex request failed"),
    Number.isInteger(status) && Number(status) >= 400 && Number(status) <= 599
      ? { status: Number(status) } : {},
    typeof upstream.type === "string" ? { type: upstream.type } : {},
    typeof upstream.code === "string" ? { code: upstream.code } : {});
}

function nativeUpstreamError(message: string): never {
  throw Object.assign(new Error(message), { status: 502, category: "upstream_error" });
}
function nativeArguments(value: unknown): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = typeof value === "string" ? JSON.parse(value) : undefined; }
  catch { nativeUpstreamError("Codex returned malformed JSON tool arguments."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) nativeUpstreamError("Codex returned non-object tool arguments.");
  return parsed as Record<string, unknown>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function processTreeRunning(child: ChildProcessWithoutNullStreams) {
  if (child.pid == null) return false;
  if (process.platform === "win32") {
    return child.exitCode == null && child.signalCode == null;
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return String(record(error).code) !== "ESRCH";
  }
}

function signalProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (process.platform !== "win32" && child.pid != null) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (String(record(error).code) === "ESRCH") return;
    }
  }
  child.kill(signal);
}

async function waitForProcessTree(child: ChildProcessWithoutNullStreams) {
  const deadline = Date.now() + CODEX_SHUTDOWN_GRACE_MS;
  while (processTreeRunning(child) && Date.now() < deadline) await wait(20);
}

async function stopCodexProcess(child: ChildProcessWithoutNullStreams) {
  if (!processTreeRunning(child)) return;
  signalProcessTree(child, "SIGTERM");
  await waitForProcessTree(child);
  if (!processTreeRunning(child)) return;
  signalProcessTree(child, "SIGKILL");
  await waitForProcessTree(child);
}

function isPinnedTupleLength(obj: Record<string, unknown>, length: number): boolean {
  if (obj.minItems === length && obj.maxItems === length) return true;
  return (
    obj.additionalItems === false &&
    obj.minItems === length &&
    obj.maxItems === undefined
  );
}

const SCHEMA_MAP_KEYS = [
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties"
] as const;
const SCHEMA_ARRAY_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
const SCHEMA_KEYS = [
  "additionalItems",
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties"
] as const;

/**
 * Codex rejects draft-7 tuple-form `items`. Collapse only homogeneous tuples
 * whose length is already exact; every other rewrite would change the caller's
 * positional or length contract, so it fails before the first RPC instead.
 */
export function toCodexCompatibleSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const obj = schema as Record<string, unknown>;
  const out = { ...obj };
  for (const key of SCHEMA_MAP_KEYS) {
    const map = obj[key];
    if (map && typeof map === "object" && !Array.isArray(map)) {
      out[key] = Object.fromEntries(
        Object.entries(map).map(([name, nested]) => [name, toCodexCompatibleSchema(nested)])
      );
    }
  }
  const dependencies = obj.dependencies;
  if (dependencies && typeof dependencies === "object" && !Array.isArray(dependencies)) {
    out.dependencies = Object.fromEntries(
      Object.entries(dependencies).map(([name, nested]) => [
        name,
        Array.isArray(nested) ? nested : toCodexCompatibleSchema(nested)
      ])
    );
  }
  for (const key of SCHEMA_ARRAY_KEYS) {
    if (Array.isArray(obj[key])) out[key] = obj[key].map(toCodexCompatibleSchema);
  }
  for (const key of SCHEMA_KEYS) {
    if (obj[key] !== undefined) out[key] = toCodexCompatibleSchema(obj[key]);
  }
  const items = obj.items;
  if (Array.isArray(items)) {
    const homogeneous = items.length > 0 && items.every((item) => isDeepStrictEqual(item, items[0]));
    if (!homogeneous || !isPinnedTupleLength(obj, items.length)) {
      throw new Error(
        `tuple-form "items" (${items.length} per-position schemas) is not supported ` +
        `unless every position uses the identical schema and the array length is pinned ` +
        `to exactly ${items.length} (minItems === maxItems === ${items.length}, or ` +
        `additionalItems: false with minItems === ${items.length}). Restructure this ` +
        `parameter as an object, or as a single "items" schema instead of a positional tuple.`
      );
    }
    out.items = toCodexCompatibleSchema(items[0]);
    out.minItems = items.length;
    out.maxItems = items.length;
    delete out.additionalItems; // vacuous once the array is pinned to exactly items.length.
  } else if (items !== undefined) {
    out.items = toCodexCompatibleSchema(items);
  }
  return out;
}

function batchToolName(input: ChatRequest) {
  let name = "__agent_bridge_batch";
  while (input.tools.some((tool) => tool.function.name === name)) name += "_";
  return name;
}

function codexDynamicTools(input: ChatRequest) {
  const tools = selectedTools(input).map(({ function: tool }) => {
    let inputSchema: unknown;
    try {
      inputSchema = toCodexCompatibleSchema(tool.parameters ?? { type: "object", properties: {} });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Codex tool "${tool.name}" has an unsupported parameter schema: ${reason}`);
    }
    return {
      type: "function" as const,
      name: tool.name,
      description: tool.description ?? "",
      inputSchema
    };
  });
  if (!tools.length) return tools;
  return [...tools, {
    type: "function" as const,
    name: batchToolName(input),
    description: "Submit multiple independent host function calls together. Use the exact arguments from each named function's schema. Never batch calls that depend on each other's results.",
    inputSchema: {
      type: "object", properties: { calls: { type: "array", minItems: 1, items: {
        type: "object", properties: {
          name: { type: "string", enum: tools.map((tool) => tool.name) },
          arguments: { type: "object", additionalProperties: true }
        }, required: ["name", "arguments"], additionalProperties: false
      } } }, required: ["calls"], additionalProperties: false
    }
  }];
}

function command() {
  return resolveCommand(process.env.AGENT_BRIDGE_CODEX_COMMAND ?? "codex");
}

// The reconnect lane spawns `codex login` and `codex login status`, and must
// resolve the same executable the turn lane runs.
export { command as codexCommand };

function resolveCommand(cmd: string): string {
  if (process.env.AGENT_BRIDGE_CODEX_COMMAND) return process.env.AGENT_BRIDGE_CODEX_COMMAND;
  const home = homedir();
  const candidates = [
    join(home, ".local/bin", cmd),
    join(home, ".cargo/bin", cmd),
    join("/opt/homebrew/bin", cmd),
    join("/usr/local/bin", cmd)
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return cmd;
}

export function codexTurnTimeoutMs(
  value = process.env.AGENT_BRIDGE_CODEX_TIMEOUT_MS
) {
  if (value === undefined) return DEFAULT_CODEX_TURN_TIMEOUT_MS;
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error("AGENT_BRIDGE_CODEX_TIMEOUT_MS must be a positive integer");
  }
  return timeout;
}

export function codexHandshakeTimeoutMs(
  value = process.env.AGENT_BRIDGE_CODEX_HANDSHAKE_TIMEOUT_MS
) {
  if (value === undefined) return DEFAULT_CODEX_HANDSHAKE_TIMEOUT_MS;
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error(
      "AGENT_BRIDGE_CODEX_HANDSHAKE_TIMEOUT_MS must be a positive integer"
    );
  }
  return timeout;
}

function codexHandshakeError(reason: "aborted" | "timeout", timeoutMs?: number) {
  return Object.assign(
    new Error(
      reason === "timeout"
        ? `Codex handshake timed out after ${timeoutMs} ms.`
        : "Codex handshake aborted."
    ),
    { phase: "handshake", reason, ...(timeoutMs ? { timeoutMs } : {}) }
  );
}

/**
 * A function the model made up rather than one Codex has: GPT-6 Sol calls browser_navigate, trained on Codex's own
 * tools, though the bridge offers none. Refusing it ended the whole turn; it goes to the caller like any call instead,
 * as an OpenAI-compatible API returns one, and the caller's runtime answers that no such tool exists. Discovery, the
 * batch tool, foreign namespaces and a turn that allowed no tool stay refused.
 */
function madeUp(name: unknown) {
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) &&
    name !== "tool_search_tool" && !name.startsWith("__agent_bridge_batch");
}

export function completedCodexTurn(
  content: string,
  toolCalls: ChatTurn["toolCalls"],
  usage?: ChatTurn["usage"],
  tools: ChatRequest["tools"] = []
): ChatTurn {
  const recovered = !toolCalls.length
    ? recoverTextToolCall(content, tools)
    : undefined;
  const calls = recovered ? [recovered] : toolCalls;
  if (!content && !calls.length) {
    throw new Error("Codex bridge returned no assistant turn");
  }
  return {
    content: recovered ? null : content || null,
    toolCalls: calls,
    finishReason: calls.length ? "tool_calls" : "stop",
    usage
  };
}

export function recoverTextToolCall(
  content: string,
  tools: ChatRequest["tools"]
): ChatTurn["toolCalls"][number] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(content.trim());
  } catch {
    return;
  }
  const call = record(value);
  if (!tools.some(({ function: tool }) => tool.name === call.name)) return;
  let args = call.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return;
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  return {
    id: `exec-${crypto.randomUUID()}`,
    name: String(call.name),
    arguments: args as Record<string, unknown>
  };
}

export function codexEnvironment(home: string) {
  const env: Record<string, string> = {
    HOME: home,
    CODEX_HOME: process.env.CODEX_HOME ?? join(homedir(), ".codex")
  };
  for (const key of ["PATH", "SHELL", "TMPDIR", "TEMP", "TMP", "USER", "LANG", "LC_ALL"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  return env;
}

function rpc(child: ChildProcessWithoutNullStreams, onMessage: (message: RpcMessage) => void) {
  let nextId = 1;
  let closedError: Error | undefined;
  const pending = new Map<
    number | string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      const message = JSON.parse(line) as RpcMessage;
      if (message.id != null && !message.method) {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.error) request.reject(codexError(message.error));
        else request.resolve(message.result);
      } else {
        onMessage(message);
      }
    } catch {
      // Codex may print non-protocol startup output.
    }
  });
  return {
    request(method: string, params: unknown) {
      if (closedError) return Promise.reject(closedError);
      const id = nextId++;
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
    },
    notify(method: string, params?: unknown) {
      child.stdin.write(`${JSON.stringify({ method, ...(params === undefined ? {} : { params }) })}\n`);
    },
    close(error = new Error("Codex app-server closed")) {
      closedError ??= error;
      const failure = closedError;
      lines.close();
      pending.forEach(({ reject }) => reject(failure));
      pending.clear();
    }
  };
}

function tokenUsage(params: Record<string, unknown>) {
  const last = record(record(params.tokenUsage).last);
  if (typeof last.totalTokens !== "number") return;
  return {
    promptTokens: Number(last.inputTokens ?? 0),
    completionTokens: Number(last.outputTokens ?? 0),
    totalTokens: last.totalTokens,
    reasoningTokens: Number(last.reasoningOutputTokens ?? 0)
  };
}

export function imageCapabilitiesFromCodexProbe(
  imageGeneration: unknown,
  fingerprint: ImageCapabilities["fingerprint"],
  error?: string
): ImageCapabilities {
  const status =
    imageGeneration === true
      ? "supported"
      : imageGeneration === false
        ? "unsupported"
        : "unknown";
  const capability = {
    status,
    probe: "app-server:modelProvider/capabilities/read",
    evidence: error ?? `imageGeneration=${String(imageGeneration)}`,
    supported_openai_params: ["n", "response_format"],
    parameter_constraints: {
      n: { enum: [1] },
      response_format: { enum: ["b64_json"] }
    },
    provider_capabilities: {
      runtime: "codex app-server",
      self_report: { imageGeneration },
      imagegen_tool: {
        controllable_parameters: [
          "prompt",
          "referenced_image_paths",
          "num_last_images_to_include"
        ],
        backend_defaults: { size: "auto" }
      }
    }
  } as const;
  return {
    generation: { ...capability },
    edit: {
      ...capability,
      parameter_constraints: {
        ...capability.parameter_constraints,
        images: {
          min_items: 1,
          max_items: MAX_EDIT_IMAGES,
          schema_max_items: MAX_EDIT_IMAGES,
          max_items_source: "openai_schema",
          runtime_max_items: null,
          max_image_bytes: MAX_IMAGE_BYTES,
          max_total_request_bytes: MAX_IMAGE_BODY,
          multipart_fields: ["image", "image[]"],
          json_refs: {
            file_id: true,
            image_url: {
              schemes: ["data"],
              max_chars: MAX_IMAGE_URL_CHARS
            }
          }
        }
      }
    },
    responsesImageGeneration: {
      ...capability,
      supported_openai_params: [],
      parameter_constraints: {}
    },
    fingerprint
  };
}

async function probeCodexImageCapabilities(
  fingerprint: ImageCapabilities["fingerprint"]
): Promise<ImageCapabilities> {
  const cwd = await mkdtemp(join(tmpdir(), "agent-bridge-codex-capabilities-"));
  const isolatedCodexHome = join(cwd, ".codex");
  let child: ChildProcessWithoutNullStreams | undefined;
  let client: ReturnType<typeof rpc> | undefined;
  let stderr = "";
  const timeout = setTimeout(() => {
    client?.close(new Error("Codex image capability probe timed out"));
  }, 10_000);
  timeout.unref();
  try {
    await mkdir(isolatedCodexHome);
    const configuredCodexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
    await copyFile(
      join(configuredCodexHome, "config.toml"),
      join(isolatedCodexHome, "config.toml")
    ).catch((error) => {
      if (record(error).code !== "ENOENT") throw error;
    });
    child = spawn(
      command(),
      [
        "--disable", "shell_tool",
        "--disable", "unified_exec",
        "--disable", "apps",
        "--disable", "browser_use",
        "--disable", "computer_use",
        "--enable", "image_generation",
        "--disable", "multi_agent",
        "app-server",
        "--stdio"
      ],
      {
        cwd,
        env: { ...codexEnvironment(cwd), CODEX_HOME: isolatedCodexHome },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32"
      }
    );
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    client = rpc(child, () => {});
    child.once("error", (error) => client?.close(error));
    child.once("close", (code) => {
      client?.close(new Error(`Codex capability probe exited ${code}: ${stderr.slice(-1000)}`));
    });
    await client.request("initialize", {
      clientInfo: { name: "agent-bridge", title: "Agent Bridge", version: "0.1.12" },
      capabilities: { experimentalApi: true, requestAttestation: false }
    });
    client.notify("initialized");
    const result = record(
      await client.request("modelProvider/capabilities/read", {})
    );
    return imageCapabilitiesFromCodexProbe(result.imageGeneration, fingerprint);
  } catch (error) {
    return imageCapabilitiesFromCodexProbe(
      undefined,
      fingerprint,
      error instanceof Error ? error.message : "Codex capability probe failed"
    );
  } finally {
    clearTimeout(timeout);
    client?.close();
    if (child) await stopCodexProcess(child);
    await rm(cwd, { recursive: true, force: true });
  }
}

export function inputCapabilitiesFromCodexSchema(
  userInputTypes: string[] | null,
  error?: string,
  imageDetails: string[] = ["auto", "low", "high"]
): InputCapabilities {
  const status = (supported: boolean) =>
    userInputTypes === null ? "unknown" as const : supported ? "supported" as const : "unsupported" as const;
  const capability = (
    kind: "image" | "audio" | "pdf",
    supportedTypes: string[],
    parts: string[],
    constraints: Record<string, unknown>
  ) => {
    const supported = supportedTypes.some((type) => userInputTypes?.includes(type));
    return {
      status: status(supported),
      probe: "app-server generated UserInput schema",
      evidence: error ?? `${kind}: ${supported ? "supported" : "not advertised"}`,
      supported_openai_content_parts: supported ? parts : [],
      parameter_constraints: supported ? constraints : {},
      provider_capabilities: {
        runtime: "codex app-server",
        user_input_types: userInputTypes ?? []
      }
    };
  };
  return {
    image: capability(
      "image",
      ["image"],
      ["image_url", "input_image"],
      {
        detail: { enum: imageDetails },
        source: { enum: ["http", "https", "data"] },
        max_decoded_bytes: MAX_INPUT_BYTES
      }
    ),
    audio: capability(
      "audio",
      ["audio"],
      ["input_audio"],
      { format: { enum: ["wav", "mp3"] }, max_decoded_bytes: MAX_INPUT_BYTES }
    ),
    pdf: capability("pdf", ["file", "localFile"], ["file", "input_file"], {})
  };
}

async function probeCodexInputCapabilities(): Promise<InputCapabilities> {
  const cwd = await mkdtemp(join(tmpdir(), "agent-bridge-codex-inputs-"));
  try {
    await exec(
      command(),
      ["app-server", "generate-json-schema", "--experimental", "--out", cwd],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }
    );
    const schema = JSON.parse(await readFile(join(cwd, "ClientRequest.json"), "utf8"));
    const definitions = record(schema.definitions);
    const userInput = record(definitions.UserInput);
    const imageDetailEnum = record(definitions.ImageDetail).enum;
    const imageDetails = Array.isArray(imageDetailEnum)
      ? imageDetailEnum.filter((value: unknown): value is string => typeof value === "string")
      : [];
    const variants = Array.isArray(userInput.oneOf) ? userInput.oneOf : [];
    const types = variants.flatMap((variant) => {
      const property = record(record(record(variant).properties).type);
      return Array.isArray(property.enum)
        ? property.enum.filter((value): value is string => typeof value === "string")
        : [];
    });
    return inputCapabilitiesFromCodexSchema(
      types,
      undefined,
      imageDetails.length ? imageDetails : undefined
    );
  } catch (error) {
    return inputCapabilitiesFromCodexSchema(
      null,
      error instanceof Error ? error.message : "Codex input capability probe failed"
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function discoverCodexModels() {
  const cwd = await mkdtemp(join(tmpdir(), "agent-bridge-codex-models-"));
  const child = spawn(command(), ["app-server", "--stdio"], {
    cwd, env: codexEnvironment(cwd), stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32"
  });
  const client = rpc(child, () => {});
  child.stderr.resume();
  child.once("error", (error) => client.close(error));
  child.once("close", () => client.close(new Error("Codex model discovery exited")));
  const timeout = setTimeout(() => client.close(new Error("Codex model discovery timed out")), 10_000);
  timeout.unref();
  try {
    await client.request("initialize", {
      clientInfo: { name: "agent-bridge", version: "0.1.0" }
    });
    client.notify("initialized");
    const models: Array<{ id: string; name: string; reasoningEfforts: string[]; defaultReasoningEffort?: string }> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = record(await client.request("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) }));
      if (!Array.isArray(page.data)) throw new Error("Codex returned an invalid model catalog");
      for (const value of page.data) {
        const model = record(value);
        if (model.hidden === true || typeof model.model !== "string" || !model.model) continue;
        const efforts = Array.isArray(model.supportedReasoningEfforts)
          ? model.supportedReasoningEfforts.map((value) => String(record(value).reasoningEffort)).filter((value) => REASONING.has(value))
          : [];
        const defaultEffort = String(model.defaultReasoningEffort ?? "");
        models.push({ id: model.model, name: typeof model.displayName === "string" ? model.displayName : model.model,
          reasoningEfforts: efforts,
          ...(REASONING.has(defaultEffort) ? { defaultReasoningEffort: defaultEffort } : {}) });
      }
      cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Codex repeated a model catalog cursor");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  } finally {
    clearTimeout(timeout);
    client.close();
    await stopCodexProcess(child);
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function detectCodex() {
  const cmd = command();
  let version: string | null = null;
  try {
    const { stdout } = await exec(cmd, ["--version"], { timeout: 5_000 });
    version = stdout.trim();
  } catch (error) {
    const fingerprint = await executableFingerprint(cmd, null);
    return {
      id: "codex" as const,
      name: "Codex",
      available: false,
      version: null,
      error: error instanceof Error ? error.message : "Codex CLI not found.",
      models: [],
      inputs: inputCapabilitiesFromCodexSchema(null, "Codex CLI unavailable"),
      images: imageCapabilitiesFromCodexProbe(
        undefined,
        fingerprint,
        "Codex CLI unavailable"
      )
    };
  }

  const fingerprint = await executableFingerprint(cmd, version);
  const images = probeCodexImageCapabilities(fingerprint);
  const inputs = probeCodexInputCapabilities();

  try {
    const models = await discoverCodexModels();
    return {
      id: "codex" as const,
      name: "Codex",
      available: models.length > 0,
      version,
      error: models.length ? null : "Codex returned no models.",
      models,
      inputs: await inputs,
      images: await images
    };
  } catch (error) {
    return {
      id: "codex" as const,
      name: "Codex",
      available: false,
      version,
      error: error instanceof Error ? error.message : "Codex unavailable.",
      models: [],
      inputs: await inputs,
      images: await images
    };
  }
}

type RunOptions = NonNullable<Parameters<ChatRunner>[1]>;

const sessions = new Set<CodexSession>();

class CodexSession {
  private readonly client: ReturnType<typeof rpc>;
  private threadId?: string;
  private native?: { request: ResponsesRequest; plan: NativePlan; output: NativeItem[]; onItem?: (item: NativeItem) => void; turnId?: string };

  private content = "";
  private stderr = "";
  private usage?: ChatTurn["usage"];
  private rawUsage?: ChatTurn["usage"];
  private rawUsageComplete = true;
  private totalUsage?: ChatTurn["usage"];
  private lastUsage?: ChatTurn["usage"];
  private readonly toolCalls: ChatTurn["toolCalls"] = [];
  private waiter?: {
    input: ChatRequest;
    options: RunOptions;
    resolve: (turn: ChatTurn) => void;
    reject: (error: Error) => void;
    abort: () => void;
  };
  private timeout?: NodeJS.Timeout;
  private cleanup?: Promise<void>;

  private constructor(
    private readonly cwd: string,
    private readonly child: ChildProcessWithoutNullStreams
  ) {
    this.client = rpc(child, (message) => {
      try { this.onMessage(message); }
      catch (error) { void this.close(error instanceof Error ? error : new Error("Codex event failed")); }
    });
    child.stderr.on("data", (chunk) => { this.stderr += chunk.toString(); });
    child.on("error", (error) => { void this.close(error); });
    child.on("close", (code) => {
      void this.close(
        new Error(`Codex exited ${code ?? "without a code"}: ${this.stderr.slice(-1000)}`)
      );
    });
  }

  static async create(input: ChatRequest, options: RunOptions, native?: { request: ResponsesRequest; plan: NativePlan; onItem?: (item: NativeItem) => void }) {
    if (options.signal?.aborted) throw codexHandshakeError("aborted");
    const timeoutMs = codexHandshakeTimeoutMs();
    const cwd = await mkdtemp(join(tmpdir(), "agent-bridge-codex-"));
    // Model metadata can select code_mode_only even when its feature is disabled.
    // Use Codex's native catalog override for this session; keep its cache untouched.
    let catalog: string | undefined;
    try {
      const cache = await readFile(join(codexEnvironment(cwd).CODEX_HOME, "models_cache.json"), "utf8")
        .catch((error) => { if (record(error).code === "ENOENT") return undefined; throw error; });
      if (native) {
        // Native tools are external host functions. Do not load personal MCPs,
        // skills or profile tools that could collide with their names.
        const nativeHome = join(cwd, ".codex");
        await mkdir(nativeHome);
        // Codex 0.163's file store truncates auth.json in place, following this
        // link, so refreshes persist without copying stale credentials back.
        for (const file of ["auth.json", "models_cache.json"]) {
          const source = join(codexEnvironment(cwd).CODEX_HOME, file);
          if (existsSync(source)) await symlink(source, join(nativeHome, file));
        }
      }
      if (cache) {
        const models = record(JSON.parse(cache)).models;
        const model = Array.isArray(models) ? models.find((model) => record(model).slug === input.model) : undefined;
        if (model) {
          catalog = join(cwd, "host-model.json");
          await writeFile(catalog, JSON.stringify({ models: [{ ...model, tool_mode: "direct", shell_type: "disabled", experimental_supported_tools: [] }] }), { mode: 0o600 });
        }
      }
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
    const child = spawn(
      command(),
      [
        "--disable", "shell_tool",
        "--disable", "unified_exec",
        "--disable", "apps",
        "--disable", "browser_use",
        "--disable", "computer_use",
        "--disable", "image_generation",
        "--disable", "multi_agent",
        // The external host executes functions; code-mode would hide their
        // batch inside an exec call that waits for those external results.
        "--disable", "code_mode_host",
        "-c", 'features.code_mode={enabled=false,direct_only_tool_namespaces=["functions"]}',
        ...(catalog ? ["-c", `model_catalog_json=${JSON.stringify(catalog)}`] : []),
        ...(native ? ["-c", 'web_search="disabled"'] : []),
        "app-server",
        "--stdio"
      ],
      {
        cwd,
        env: { ...codexEnvironment(cwd), ...(native ? { CODEX_HOME: join(cwd, ".codex") } : {}) },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32"
      }
    );
    const session = new CodexSession(cwd, child);
    sessions.add(session);
    const abort = () => {
      void session.close(codexHandshakeError("aborted"));
    };
    const timeout = setTimeout(() => {
      void session.close(codexHandshakeError("timeout", timeoutMs));
    }, timeoutMs);
    timeout.unref();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    try {
      if (native) session.native = { ...native, output: [] };
      await session.initialize(input);
      return session;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Codex initialization failed");
      await session.close(failure);
      throw failure;
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  private async initialize(input: ChatRequest) {
    // Resolved before any RPC round-trip: an unsupported tool schema should fail the
    // turn immediately, not after a handshake with a codex process that is about to be
    // torn down anyway.
    const dynamicTools = this.native ? [] : codexDynamicTools(input);
    await this.client.request("initialize", {
      clientInfo: { name: "agent-bridge", title: "Agent Bridge", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false }
    });
    this.client.notify("initialized");
    const started = record(await this.client.request("thread/start", {
      model: input.model,
      cwd: this.cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      dynamicTools,
      experimentalRawEvents: true,
      baseInstructions: this.native ? "Use only the tools supplied through additional_tools. The external host executes function calls. Never execute built-in commands, access files, browse, or use personal connectors." : HOST_TOOL_INSTRUCTIONS + (dynamicTools.length
        ? ` For two or more independent host function calls, use ${batchToolName(input)} with a calls array, including repeated calls to the same function. This also satisfies a required or named host function choice. Use each function's declared argument schema. Calls needing earlier results must stay in separate turns.`
        : "")
    }));
    const threadId = record(started.thread).id;
    if (typeof threadId !== "string") throw new Error("Codex returned no thread id");
    this.threadId = threadId;
  }

  async start(input: ChatRequest, options: RunOptions) {
    const result = this.wait(input, options);
    try {
      await this.client.request("turn/start", {
        threadId: this.threadId,
        input: [
          { type: "text", text: promptFor(input.messages, input.tool_choice), text_elements: [] },
          ...imageInputs(input).map((image) => ({
            type: "image",
            url: image.url,
            ...(image.detail ? { detail: image.detail } : {})
          })),
          ...audioInputs(input).map((audio) => ({
            type: "audio",
            url: `data:audio/${audio.format === "mp3" ? "mpeg" : "wav"};base64,${audio.data}`
          }))
        ],
        ...(input.reasoning_effort ? { effort: input.reasoning_effort } : {}),
        summary: "concise"
      });
    } catch (error) {
      void this.close(error instanceof Error ? error : new Error("Codex turn failed"));
    }
    return result;
  }

  async startNative(input: ChatRequest, options: RunOptions): Promise<NativeTurn> {
    const native = this.native!;
    const result = this.wait(input, options);
    void result.catch(() => {});
    // Injection uses the app-server's Responses-item contract, never a user transcript.
    try {
      await this.client.request("thread/inject_items", { threadId: this.threadId, items: [
        ...(native.request.instructions ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: native.request.instructions }] }] : []),
        ...native.plan.history,
        // Current declarations are the latest catalog snapshot, after historical
        // discovery receipts and assistant messages from earlier availability.
        ...(native.plan.currentTools.length ? [{ type: "additional_tools", role: "developer", tools: native.plan.currentTools }] : [])
      ] });
      await this.client.request("turn/start", { threadId: this.threadId, input: [],
        ...(input.reasoning_effort ? { effort: input.reasoning_effort } : {}), summary: native.request.reasoning?.summary ?? "concise" });
    } catch (error) { void this.close(error instanceof Error ? error : new Error("Native Responses turn failed")); }
    const turn = await result;
    return { output: native.output, usage: turn.usage };
  }

  private nativeItem(item: NativeItem) {
    const native = this.native!;
    if (item.type === "additional_tools" || (item.type === "message" && item.role !== "assistant")) return;
    if (!native.turnId) return; // inject_items can echo after its RPC reply, before turn/started.
    if (item.type === "function_call" && item.namespace === "tool_search" && item.name === "tool_search_tool") {
      if (!native.plan.discovery || native.request.tool_choice === "none") nativeUpstreamError("Undeclared native tool_search call.");
      item = { type: "tool_search_call", id: item.id, call_id: item.call_id, status: "completed",
        execution: native.plan.discovery.execution ?? "server", arguments: nativeArguments(item.arguments), encrypted_content: item.encrypted_content };
    }
    if (["custom_tool_call", "custom_tool_call_output"].includes(String(item.type))) nativeUpstreamError("Codex built-in operation refused in native Responses.");
    if (!["message", "reasoning", "function_call", "tool_search_call", "tool_search_output"].includes(String(item.type))) {
      nativeUpstreamError(`Unexpected native response item: ${item.type}`);
    }
    if (item.type === "function_call") {
      const ns = item.namespace === "functions" || item.namespace === "" ? undefined : item.namespace;
      const allowed = native.plan.registry.has(`${ns ?? ""}/${item.name}`);
      if (native.request.tool_choice === "none" || !allowed) nativeUpstreamError(`Unknown native host function: ${ns ?? ""}/${item.name}`);
      nativeArguments(item.arguments);
      item = { ...item, ...(ns ? { namespace: ns } : {}) };
      if (!ns) delete item.namespace;
    }
    if (item.type === "tool_search_call" || item.type === "tool_search_output") item = { ...item, call_id: item.call_id ?? null };
    if (item.type === "tool_search_call") {
      if (!native.plan.discovery || native.request.tool_choice === "none") nativeUpstreamError("Undeclared native search call.");
      if (!item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments)) nativeUpstreamError("Native search arguments must be an object.");
      const expected = native.plan.discovery.execution ?? "server";
      if (item.execution !== expected) nativeUpstreamError("Upstream native search execution differs from the request.");
    }
    if (item.type === "function_call" || (item.type === "tool_search_call" && (item.execution === "client" || item.call_id != null))) {
      if (typeof item.call_id !== "string" || !item.call_id || native.output.some(i => i.call_id === item.call_id) || native.plan.history.some(i => i.call_id === item.call_id)) nativeUpstreamError("Missing, stale or duplicate native call_id.");
    }
    if (item.type === "tool_search_output") {
      if (item.execution !== "server") nativeUpstreamError("Unexpected client search output from Codex.");
      try { validateNativeTools(item.tools); } catch { nativeUpstreamError("Codex returned invalid native tool definitions."); }
      const calls = native.output.filter(i => i.type === "tool_search_call" && i.execution === "server" && i.call_id === item.call_id);
      const outputs = native.output.filter(i => i.type === "tool_search_output" && i.call_id === item.call_id);
      if (calls.length <= outputs.length) nativeUpstreamError("Native hosted output has no matching search call.");
    }
    // app-server raw items carry internal chat metadata; expose only Responses fields.
    const fields = item.type === "message" ? ["type", "role", "content", "phase", "encrypted_content"]
      : item.type === "reasoning" ? ["type", "summary", "content", "encrypted_content"]
      : item.type === "function_call" ? ["type", "call_id", "name", "namespace", "arguments", "encrypted_content"]
      : ["type", "call_id", "execution", "arguments", "tools", "encrypted_content"];
    const completed: NativeItem = { ...Object.fromEntries(fields.filter(k => item[k] !== undefined).map(k => [k, item[k]])),
      id: item.id ?? `item_${crypto.randomUUID()}`, ...(item.type !== "reasoning" ? { status: "completed" } : {}) };
    if (item.type === "message" && Array.isArray(item.content)) completed.content = item.content.map(part =>
      record(part).type === "output_text" ? { type: "output_text", text: record(part).text,
        annotations: record(part).annotations ?? [], logprobs: record(part).logprobs ?? [] } : part);
    if (item.type === "tool_search_call" || item.type === "tool_search_output") completed.call_id = item.call_id ?? null;
    native.output.push(completed);
    native.onItem?.(completed);
  }

  private wait(input: ChatRequest, options: RunOptions) {
    if (this.cleanup) return Promise.reject(new Error("Codex session is closed"));
    if (this.waiter) return Promise.reject(new Error("Codex session is already running"));
    this.clearTimeout();
    this.content = "";
    const result = new Promise<ChatTurn>((resolve, reject) => {
      const abort = () => { void this.close(new Error("Codex bridge aborted")); };
      this.waiter = { input, options, resolve, reject, abort };
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener("abort", abort, { once: true });
    });
    if (!this.cleanup) this.armTimeout("Codex turn");
    return result;
  }

  private onMessage(message: RpcMessage) {
    const params = message.params ?? {};
    if (this.native && message.method === "turn/started") {
      const id = record(params.turn).id;
      if (typeof id === "string") this.native.turnId = id;
    }
    if (this.native && typeof params.turnId === "string" && params.turnId !== this.native.turnId) return;
    if (this.native && message.method === "rawResponseItem/completed") {
      this.nativeItem(record(params.item));
      return;
    }
    if (this.native && message.method === "turn/completed") {
      if (record(params.turn).status !== "completed") { void this.close(codexError(record(params.turn).error)); return; }
      if (!this.native.output.length) nativeUpstreamError("Codex returned no native response items");
      this.resolve({ content: null, toolCalls: [], finishReason: "stop", usage: this.usage });
      void this.close();
      return;
    }
    if (message.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      this.content += params.delta;
    } else if (
      (message.method === "item/reasoning/summaryTextDelta" ||
        message.method === "item/reasoning/textDelta") &&
      typeof params.delta === "string"
    ) {
      this.waiter?.options.onDelta?.({ reasoning_content: params.delta });
    } else if (message.method === "thread/tokenUsage/updated") {
      this.totalUsage = tokenUsage({ tokenUsage: { last: record(params.tokenUsage).total } }) ?? this.totalUsage;
      this.lastUsage = tokenUsage(params) ?? this.lastUsage;
      this.updateUsage();
    } else if (message.method === "rawResponseItem/completed") {
      const item = record(params.item);
      if (item.type === "custom_tool_call") {
        throw new Error(`Codex built-in operation refused: ${String(item.name)}`);
      }
      if (item.type !== "function_call") return;
      // Native discovery executes inside Codex; only declared host calls cross this boundary.
      if (item.namespace === "tool_search" && item.name === "tool_search_tool") return;
      try {
        if (typeof item.call_id !== "string" || !item.call_id || !this.waiter ||
            (item.namespace != null && item.namespace !== "" && item.namespace !== "functions")) {
          throw new Error(`Codex returned an unknown host tool call: ${String(item.name)}`);
        }
        const args: unknown = JSON.parse(String(item.arguments));
        const batch = item.name === batchToolName(this.waiter.input);
        const calls = batch ? record(args).calls : [{ name: item.name, arguments: args }];
        if (!Array.isArray(calls) || !calls.length) throw new Error("Codex returned an empty or invalid tool batch");
        const tools = selectedTools(this.waiter.input);
        for (const [index, value] of calls.entries()) {
          const call = record(value);
          if (!tools.some(({ function: tool }) => tool.name === call.name) && !(madeUp(call.name) && !batch && tools.length)) {
            throw new Error(`Codex returned an unknown host tool call: ${String(call.name)}`);
          }
          if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
            throw new Error("Codex returned non-object tool arguments");
          }
          const id = batch ? `${item.call_id}:${index}` : item.call_id;
          if (this.toolCalls.some((call) => call.id === id)) throw new Error("Codex returned duplicate tool call IDs");
          this.toolCalls.push({ id, name: String(call.name), arguments: record(call.arguments) });
        }
      } catch (error) {
        void this.close(error instanceof Error ? error : new Error("Invalid Codex tool call"));
      }
    } else if (message.method === "rawResponse/completed") {
      const next = tokenUsage({ tokenUsage: { last: params.usage } });
      if (next) {
        this.rawUsage = {
          promptTokens: (this.rawUsage?.promptTokens ?? 0) + next.promptTokens,
          completionTokens: (this.rawUsage?.completionTokens ?? 0) + next.completionTokens,
          totalTokens: (this.rawUsage?.totalTokens ?? 0) + next.totalTokens,
          reasoningTokens: (this.rawUsage?.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0),
        };
      } else this.rawUsageComplete = false;
      this.updateUsage();
      if (this.native) {
        // Return external calls before Codex tries to execute an undeclared host operation.
        if (this.native.output.some(i => i.type === "function_call" || i.type === "tool_search_call")) {
          this.resolve({ content: null, toolCalls: [], finishReason: "stop", usage: this.usage });
          void this.close();
        }
        return;
      }
      if (!this.toolCalls.length) return;
      // This is the model-response boundary, before Codex waits for dynamic tool
      // results. item/tool/call may be serialized, so it cannot delimit a batch.
      if (this.content) this.waiter?.options.onDelta?.({ content: this.content });
      this.toolCalls.forEach((call, index) => this.emitCall(call, index));
      this.resolve({ content: this.content || null, toolCalls: this.toolCalls,
        finishReason: "tool_calls", usage: this.usage });
      void this.close();
    } else if (message.method === "turn/completed") {
      const turn = record(params.turn);
      if (turn.status !== "completed") {
        void this.close(codexError(turn.error));
        return;
      }
      try {
        const completed = completedCodexTurn(
          this.content,
          this.toolCalls,
          this.usage,
          this.waiter ? selectedTools(this.waiter.input) : []
        );
        if (completed.toolCalls.length) {
          completed.toolCalls.forEach((call, index) => this.emitCall(call, index));
        } else if (completed.content) {
          this.waiter?.options.onDelta?.({ content: completed.content });
        }
        this.resolve(completed);
        void this.close();
      } catch (error) {
        void this.close(error instanceof Error ? error : new Error("Codex turn failed"));
      }
    } else if (message.method?.includes("requestApproval")) {
      void this.close(new Error(`Codex built-in operation refused: ${message.method}`));
    }
  }

  private updateUsage() {
    // Sum exact upstream completions; cumulative turn usage only fills missing reports.
    this.usage = this.rawUsage && this.rawUsageComplete ? this.rawUsage
      : this.totalUsage ?? this.rawUsage ?? this.lastUsage;
  }

  private resolve(turn: ChatTurn) {
    const waiter = this.takeWaiter();
    waiter?.resolve(turn);
  }

  private emitCall(call: ChatTurn["toolCalls"][number], index = 0) {
    this.waiter?.options.onDelta?.({
      tool_calls: [{
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) }
      }]
    });
  }

  private takeWaiter() {
    const waiter = this.waiter;
    this.waiter = undefined;
    this.clearTimeout();
    if (waiter) waiter.options.signal?.removeEventListener("abort", waiter.abort);
    return waiter;
  }

  private armTimeout(label: string) {
    this.clearTimeout();
    const timeoutMs = codexTurnTimeoutMs();
    this.timeout = setTimeout(
      () => { void this.close(new Error(`${label} timed out after ${timeoutMs} ms.`)); },
      timeoutMs
    );
    this.timeout.unref();
  }

  private clearTimeout() {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
  }

  close(error = new Error("Codex session closed")) {
    if (this.cleanup) return this.cleanup;
    this.clearTimeout();
    const waiter = this.takeWaiter();
    waiter?.reject(error);
    this.client.close(error);
    this.cleanup = (async () => {
      try {
        await stopCodexProcess(this.child);
        await rm(this.cwd, { recursive: true, force: true });
      } finally {
        sessions.delete(this);
      }
    })();
    return this.cleanup;
  }
}

export async function closeCodexSessions() {
  await Promise.all([
    ...[...sessions].map((session) => session.close()),
    ...[...imageSessions].map((close) => close())
  ]);
}

export const runCodex: ChatRunner = async (input, options = {}) => {
  const session = await CodexSession.create(input, options);
  return session.start(input, options);
};

/** Native Responses history and tool metadata never pass through Chat Completions. */
export const runCodexResponses: NativeRunner = async (input, options = {}) => {
  const plan = options.plan ?? nativePlan(input);
  const chat: ChatRequest = { model: input.model, messages: [], tools: [], tool_choice: "auto", stream: false,
    ...(input.reasoning?.effort ? { reasoning_effort: input.reasoning.effort } : {}) };
  const session = await CodexSession.create(chat, { signal: options.signal }, { request: input, plan, onItem: options.onItem });
  try {
    const turn = await session.startNative(chat, { signal: options.signal });
    const unresolved = turn.output.some(i => i.type === "tool_search_call" && i.execution === "server" &&
      !turn.output.some(o => o.type === "tool_search_output" && o.call_id === i.call_id));
    if (unresolved) nativeUpstreamError("Codex did not execute server-side native tool_search. Use client execution with a single catalog executor; no hosted search was emulated.");
    return turn;
  } finally { await session.close(); }
};

const imageSessions = new Set<() => Promise<void>>();

export const runCodexImage: ImageRunner = async (input, options = {}) => {
  if (input.size) {
    throw Object.assign(new Error("Codex app-server does not expose image size control."), {
      status: 400
    });
  }
  const cwd = await mkdtemp(join(tmpdir(), "agent-bridge-codex-image-"));
  const child = spawn(
    command(),
    [
      "--disable", "shell_tool",
      "--disable", "unified_exec",
      "--disable", "apps",
      "--disable", "browser_use",
      "--disable", "computer_use",
      "--enable", "image_generation",
      "--disable", "multi_agent",
      "app-server",
      "--stdio"
    ],
    {
      cwd,
      env: codexEnvironment(cwd),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32"
    }
  );
  let stderr = "";
  let threadDirectory: string | undefined;
  let removeThreadDirectory = false;
  let verifiedSavedPath: string | undefined;
  let settled = false;
  let timeout: NodeJS.Timeout | undefined;
  let cleanup: Promise<void> | undefined;
  let terminalError: Error | undefined;
  const client = rpc(child, (message) => onMessage(message));
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

  let resolveImage!: (result: { b64Json: string; revisedPrompt?: string }) => void;
  let rejectImage!: (error: Error) => void;
  const result = new Promise<{ b64Json: string; revisedPrompt?: string }>((resolve, reject) => {
    resolveImage = resolve;
    rejectImage = reject;
  });
  void result.catch(() => {});
  let image: Record<string, unknown> | undefined;

  const close = (error = terminalError) => cleanup ??= (async () => {
    if (timeout) clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
    client.close(error);
    await stopCodexProcess(child);
    await rm(cwd, { recursive: true, force: true });
    if (removeThreadDirectory && verifiedSavedPath) {
      await rm(verifiedSavedPath, { force: true });
    }
    if (removeThreadDirectory && threadDirectory) {
      await rmdir(threadDirectory).catch((cause) => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(String(record(cause).code))) {
          throw cause;
        }
      });
    }
  })();

  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    terminalError = error;
    rejectImage(error);
    void close(error).catch(() => {});
  };
  const abort = () => fail(new Error("Codex image generation aborted"));
  const timeoutMs = codexTurnTimeoutMs();
  timeout = setTimeout(
    () => fail(new Error(`Codex image generation timed out after ${timeoutMs} ms.`)),
    timeoutMs
  );
  timeout.unref();
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });

  function onMessage(message: RpcMessage) {
    const params = message.params ?? {};
    if (message.method === "item/completed") {
      const item = record(params.item);
      if (item.type === "imageGeneration") {
        if (image) fail(new Error("Codex returned more than one image"));
        else image = item;
      }
      return;
    }
    if (message.method !== "turn/completed") return;
    const turn = record(params.turn);
    if (turn.status !== "completed") {
      fail(codexError(turn.error));
      return;
    }
    if (!image || typeof image.result !== "string") {
      fail(new Error("Codex returned no image generation item"));
      return;
    }
    if (image.failure) {
      fail(new Error(`Codex image generation failed: ${JSON.stringify(image.failure)}`));
      return;
    }
    try {
      validateImageBase64(image.result);
      settled = true;
      resolveImage({
        b64Json: image.result,
        ...(typeof image.revisedPrompt === "string"
          ? { revisedPrompt: image.revisedPrompt }
          : {})
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Codex returned an invalid image"));
    }
  }

  imageSessions.add(close);
  child.on("error", fail);
  child.on("close", (code) => {
    if (!settled) fail(new Error(`Codex exited ${code ?? "without a code"}: ${stderr.slice(-1000)}`));
  });

  try {
    await client.request("initialize", {
      clientInfo: { name: "agent-bridge", title: "Agent Bridge", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false }
    });
    client.notify("initialized");
    const started = record(await client.request("thread/start", {
      ...(input.model ? { model: input.model } : {}),
      cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      baseInstructions:
        "Call the built-in image generation tool exactly once, using the user's prompt verbatim. Do not call any other tool."
    }));
    const threadId = record(started.thread).id;
    if (typeof threadId !== "string") throw new Error("Codex returned no thread id");
    const generatedRoot = join(codexEnvironment(cwd).CODEX_HOME, "generated_images");
    threadDirectory = ownedChild(generatedRoot, threadId);
    removeThreadDirectory = !existsSync(threadDirectory);
    await client.request("turn/start", {
      threadId,
      input: [
        {
          type: "text",
          text: input.imagePaths?.length
            ? `Edit the attached image using this prompt verbatim:\n${input.prompt}`
            : `Generate an image using this prompt verbatim:\n${input.prompt}`,
          text_elements: []
        },
        ...(input.imagePaths ?? []).map((path) => ({ type: "localImage", path }))
      ],
      summary: "concise"
    });
    const output = await result;
    if (typeof image?.savedPath === "string" && threadDirectory) {
      const saved = await readOwnedImage(image.savedPath, threadDirectory);
      if (removeThreadDirectory) verifiedSavedPath = image.savedPath;
      if (!Buffer.from(saved, "base64").equals(Buffer.from(output.b64Json, "base64"))) {
        throw new Error("Codex image result did not match its saved output");
      }
    }
    return output;
  } finally {
    try {
      await close();
    } finally {
      imageSessions.delete(close);
    }
  }
};
