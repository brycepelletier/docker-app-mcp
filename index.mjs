#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { IMAGE_LABEL, MANAGED_LABEL, REQUEST_LABEL, assertManaged, exchangeCapability, resourceName, runDocker, validateRequestId } from "./runtime/docker.mjs";

const VERSION = "0.1.0";
const IMAGE = process.env.DOCKER_OPERATOR_RUNNER_IMAGE ?? "environment-controller-actions-runner:local";
const LABELS = ["self-hosted", "linux", "x64", "environment-controller-ci"];
const server = new Server({ name: "docker-app-mcp", version: VERSION }, { capabilities: { tools: {} } });
const idSchema = z.object({ request_id: z.string() });
const startSchema = z.object({ request_id: z.string(), repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), registration_capability: z.string().url() });
const result = value => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

async function docker(args, options) { const response = await runDocker(args, options); if (response.code !== 0) throw new Error(response.stderr.text || response.stdout.text || "Docker operation failed."); return response; }
async function discoverWorkspace() {
  const listed = await server.listRoots();
  const roots = listed?.roots ?? [];
  if (roots.length !== 1) throw new Error(`docker-app-mcp requires exactly one workspace root; received ${roots.length}.`);
  const url = new URL(roots[0].uri);
  if (url.protocol !== "file:") throw new Error("docker-app-mcp supports only a local file workspace.");
  const workspace = fs.realpathSync.native(fileURLToPath(url));
  if (path.basename(workspace).toLowerCase() !== "environment-controller") throw new Error("The authorized workspace is not environment-controller.");
  return workspace;
}
async function inspect(requestId) { const name = resourceName(requestId); const response = await runDocker(["container", "inspect", name, "--format", "{{json .}}"]); return response.code === 0 ? { name, value: JSON.parse(response.stdout.text) } : null; }
async function runnerStatus(requestId) { const found = await inspect(requestId); if (!found) return { request_id: requestId, state: "ABSENT" }; assertManaged(found.value.Config?.Labels, requestId); return { request_id: requestId, name: found.name, state: found.value.State?.Running ? "running" : found.value.State?.Status, health: found.value.State?.Health?.Status ?? "unavailable", image: found.value.Config?.Image }; }

const tools = [
  { name: "docker_status", description: "Check Docker daemon availability.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "list_managed_resources", description: "List Docker Operator-owned runner resources.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "build_runner_image", description: "Build the authorized runner image from the MCP workspace root.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "start_runner", description: "Consume a one-time GitHub registration capability and start a runner.", inputSchema: { type: "object", properties: { request_id: { type: "string" }, repository: { type: "string" }, registration_capability: { type: "string" } }, required: ["request_id", "repository", "registration_capability"], additionalProperties: false } },
  { name: "runner_status", description: "Inspect one owned runner.", inputSchema: { type: "object", properties: { request_id: { type: "string" } }, required: ["request_id"], additionalProperties: false } },
  { name: "runner_logs", description: "Read bounded logs from one owned runner.", inputSchema: { type: "object", properties: { request_id: { type: "string" }, tail: { type: "integer", minimum: 1, maximum: 500 } }, required: ["request_id"], additionalProperties: false } },
  { name: "stop_runner", description: "Remove one runner after ownership-label verification.", inputSchema: { type: "object", properties: { request_id: { type: "string" } }, required: ["request_id"], additionalProperties: false } }
];
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args = {} } = request.params;
  switch (name) {
    case "docker_status": { const response = await docker(["info", "--format", "{{json .ServerVersion}} {{json .OSType}} {{json .Architecture}}"]); return result({ available: true, details: response.stdout.text.trim() }); }
    case "list_managed_resources": { const containers = await docker(["ps", "-a", "--filter", `label=${MANAGED_LABEL}=true`, "--format", "{{json .}}"]); const images = await docker(["image", "ls", "--filter", `label=${IMAGE_LABEL}=true`, "--format", "{{json .}}"]); return result({ containers: containers.stdout.text.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse), images: images.stdout.text.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) }); }
    case "build_runner_image": { const workspace = await discoverWorkspace(); const dockerfile = path.join(workspace, ".github", "ci", "Dockerfile"); if (!fs.existsSync(dockerfile) || !fs.statSync(dockerfile).isFile()) throw new Error("Authorized runner Dockerfile was not found."); await docker(["build", "--label", `${IMAGE_LABEL}=true`, "--file", dockerfile, "--tag", IMAGE, workspace], { timeoutMs: 15 * 60_000 }); return result({ image: IMAGE, state: "BUILT" }); }
    case "start_runner": { const parsed = startSchema.parse(args); validateRequestId(parsed.request_id); if (await inspect(parsed.request_id)) throw new Error("A runner already exists for this request_id."); const token = await exchangeCapability(parsed.registration_capability); const runnerName = resourceName(parsed.request_id); await docker(["create", "--interactive", "--name", runnerName, "--label", `${MANAGED_LABEL}=true`, "--label", `${REQUEST_LABEL}=${parsed.request_id}`, "--env", `RUNNER_NAME=${runnerName}`, "--env", `RUNNER_REPOSITORY=${parsed.repository}`, "--env", `RUNNER_LABELS=${LABELS.slice(1).join(",")}`, IMAGE]); const started = await runDocker(["start", "--attach", "--interactive", runnerName], { input: `${token}\n`, timeoutMs: 20_000 }).catch(() => null); const current = await runnerStatus(parsed.request_id); const logs = await runDocker(["logs", "--tail", "100", runnerName]); const ready = current.state === "running" && `${started?.stdout.text ?? ""}${logs.stdout.text}`.includes("RUNNER_READY"); if (!ready) throw new Error("Runner did not reach its ready marker; inspect runner_logs."); return result({ runner_ready_handle: { request_id: parsed.request_id, handle: `runner-ready://environment-controller/${parsed.request_id}`, runner: { name: runnerName, labels: LABELS }, container: { state: current.state, health: current.health }, validation: { actions_runner: "ready", python: "ready", platformio: "ready", toolchain: "ready" }, state: "READY" } }); }
    case "runner_status": return result(await runnerStatus(validateRequestId(idSchema.parse(args).request_id)));
    case "runner_logs": { const parsed = z.object({ request_id: z.string(), tail: z.number().int().min(1).max(500).default(200) }).parse(args); const found = await inspect(validateRequestId(parsed.request_id)); if (!found) throw new Error("Managed runner was not found."); assertManaged(found.value.Config?.Labels, parsed.request_id); const logs = await docker(["logs", "--tail", String(parsed.tail), found.name]); return result({ request_id: parsed.request_id, logs: logs.stdout.text, truncated: logs.stdout.truncated || logs.overflow }); }
    case "stop_runner": { const requestId = validateRequestId(idSchema.parse(args).request_id); const found = await inspect(requestId); if (!found) return result({ request_id: requestId, state: "ABSENT" }); assertManaged(found.value.Config?.Labels, requestId); await docker(["rm", "--force", found.name]); return result({ request_id: requestId, state: "REMOVED" }); }
    default: throw new Error(`Unknown tool '${name}'.`);
  }
});
await server.connect(new StdioServerTransport());
