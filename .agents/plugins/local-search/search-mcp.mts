import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const workspace = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const maxQueryLength = 256;
const maxMatches = 100;

type RequestID = string | number | null;

interface JsonRpcRequest {
  readonly id?: RequestID;
  readonly method?: string;
  readonly params?: { readonly name?: unknown; readonly arguments?: Record<string, unknown> };
}

interface SearchResult {
  readonly matches: string[];
  readonly truncated: boolean;
}

const searchTool = {
  name: "search_workspace",
  description:
    "Search workspace files for literal text. Respects ignore rules and skips hidden files and symlinks.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", minLength: 1, maxLength: maxQueryLength } },
    required: ["query"],
    additionalProperties: false,
  },
};

async function search(params: JsonRpcRequest["params"]): Promise<SearchResult> {
  if (params?.name !== searchTool.name) throw new Error("Unknown search tool");

  const args = params.arguments;
  const query = args?.query;
  if (
    typeof query !== "string" ||
    Object.keys(args ?? {}).length !== 1 ||
    !query ||
    Array.from(query).length > maxQueryLength ||
    /[\0\r\n]/.test(query)
  ) {
    throw new Error(`Expected one single-line query of 1 to ${maxQueryLength} characters`);
  }

  let stdout: string;
  let truncated = false;
  try {
    const result = await exec(
      "rg",
      [
        "--no-config",
        "--fixed-strings",
        "--no-follow",
        "--glob",
        "!.*",
        "--line-number",
        "--with-filename",
        "--no-heading",
        "--color=never",
        "--max-columns=300",
        "--",
        query,
        ".",
      ],
      { cwd: workspace, timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
    );
    stdout = result.stdout;
  } catch (caught) {
    const error = caught as { code?: unknown; stdout: string };
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      stdout = error.stdout.slice(0, error.stdout.lastIndexOf("\n") + 1);
      truncated = true;
    } else if (error.code === 1) {
      stdout = "";
    } else {
      throw error;
    }
  }

  const lines = stdout.trimEnd().split("\n").filter(Boolean);
  return { matches: lines.slice(0, maxMatches), truncated: truncated || lines.length > maxMatches };
}

function reply(
  id: RequestID,
  response: { result: unknown } | { error: { code: number; message: string } },
) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...response }) + "\n");
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  let request: JsonRpcRequest | null;
  try {
    request = JSON.parse(line);
  } catch {
    reply(null, { error: { code: -32700, message: "Invalid JSON" } });
    continue;
  }

  if (request?.id === undefined) continue;
  const { id, method, params } = request;
  switch (method) {
    case "initialize":
      reply(id, {
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "local-search", version: "0.1.0" },
        },
      });
      break;
    case "ping":
      reply(id, { result: {} });
      break;
    case "tools/list":
      reply(id, { result: { tools: [searchTool] } });
      break;
    case "tools/call":
      try {
        const matches = await search(params);
        reply(id, { result: { content: [{ type: "text", text: JSON.stringify(matches) }] } });
      } catch (error) {
        reply(id, {
          result: { isError: true, content: [{ type: "text", text: (error as Error).message }] },
        });
      }
      break;
    default:
      reply(id, { error: { code: -32601, message: "Method not found" } });
  }
}
