import { spawn } from "node:child_process";

export const MANAGED_LABEL = "io.brycepelletier.docker-operator.managed";
export const REQUEST_LABEL = "io.brycepelletier.docker-operator.request-id";
export const IMAGE_LABEL = "io.brycepelletier.docker-operator.image";
export const MAX_OUTPUT_BYTES = 64 * 1024;

export function validateRequestId(value) {
  if (!/^pr-[1-9][0-9]*-[1-9][0-9]*$/.test(value)) throw new Error("request_id must use pr-<PR_NUMBER>-<GITHUB_WORKFLOW_RUN_ID>.");
  return value;
}

export function resourceName(requestId) { return `environment-controller-${validateRequestId(requestId)}`; }

export function assertManaged(labels, requestId) {
  if (labels?.[MANAGED_LABEL] !== "true" || labels?.[REQUEST_LABEL] !== validateRequestId(requestId)) throw new Error("Refusing to mutate a resource not owned by Docker Operator.");
}

export function boundedText(value, maxBytes = MAX_OUTPUT_BYTES) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value ?? "", "utf8");
  return buffer.length <= maxBytes ? { text: buffer.toString("utf8"), truncated: false } : { text: buffer.subarray(buffer.length - maxBytes).toString("utf8"), truncated: true };
}

export function runDocker(args, { input = "", timeoutMs = 300_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = []; const stderr = []; let stdoutBytes = 0; let stderrBytes = 0; let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const capture = (target, chunk, stream) => { if (stream === "stdout") stdoutBytes += chunk.length; else stderrBytes += chunk.length; if ((stream === "stdout" ? stdoutBytes : stderrBytes) <= MAX_OUTPUT_BYTES * 4) target.push(chunk); };
    child.stdout.on("data", chunk => capture(stdout, chunk, "stdout")); child.stderr.on("data", chunk => capture(stderr, chunk, "stderr"));
    child.on("error", error => finish(reject, error));
    child.on("close", code => finish(resolve, { code: code ?? -1, stdout: boundedText(Buffer.concat(stdout)), stderr: boundedText(Buffer.concat(stderr)), overflow: stdoutBytes > MAX_OUTPUT_BYTES || stderrBytes > MAX_OUTPUT_BYTES }));
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(reject, new Error(`Docker operation timed out after ${timeoutMs} ms.`)); }, timeoutMs);
    child.stdin.end(input || undefined);
  });
}

export async function exchangeCapability(reference, fetchImpl = fetch) {
  const url = new URL(reference);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) throw new Error("registration_capability must use HTTPS or loopback HTTP.");
  const response = await fetchImpl(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Registration capability exchange failed with HTTP ${response.status}.`);
  const payload = await response.json();
  if (typeof payload.token !== "string" || payload.token.length < 20) throw new Error("Registration broker returned an invalid credential.");
  return payload.token;
}
