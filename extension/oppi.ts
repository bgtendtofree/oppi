/**
 * oppi: Pi with tools rebuilt from the Harness Leaderboard trajectory findings.
 *
 * Load with `pi --extension oppi.ts` (or the `oppi` launcher). One self-contained file, so a harness
 * runner only has to upload it. It overrides Pi's four default tools and appends a short guidance
 * section to Pi's native system prompt (keeping the prompt, skills, context files, custom prompts,
 * and other active tools intact):
 *
 *   bash   timeout in non-interactive runs (300s default; none by default in interactive runs;
 *          OPPI_BASH_TIMEOUT overrides, 0/off disables), stated in the tool description and result;
 *          on timeout only the foreground command is stopped, background jobs (`cmd &`, nohup,
 *          setsid, daemons) keep running; output goes to a file, so a chatty background job can
 *          neither block the call nor die of SIGPIPE; long output keeps 1/3 head + 2/3 tail, cut on
 *          line boundaries, with the full output saved and a `sed -n` hint; carriage-return
 *          progress bars are collapsed; codemode receives the same structured output as Pi's
 *          built-in bash.
 *   read   Pi's read, but an image result names its file.
 *   edit   Pi's multi-edit, but the result shows the changed lines (no bare "success").
 *   write  Pi's write, but the result says what was written.
 *   all    common argument aliases (file_path, cmd, old_string, ...) are accepted; anything else
 *          fails with Pi's validation error, which names the expected parameter.
 *
 * Settings (environment): OPPI_BASH_TIMEOUT (seconds; override for both modes, 0/off disables;
 * unset means 300s in non-interactive runs and no timeout in interactive runs), OPPI_MAX_OUTPUT_CHARS
 * (default 12000), OPPI_OUTPUT_DIR (default /tmp/oppi-output).
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const parseTimeoutEnv = (): number | undefined => {
	const raw = process.env.OPPI_BASH_TIMEOUT?.trim().toLowerCase();
	if (!raw) return undefined;
	if (raw === "0" || raw === "off" || raw === "false") return 0;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : undefined;
};
const CONFIGURED_TIMEOUT_S = parseTimeoutEnv();
const HEADLESS_DEFAULT_TIMEOUT_S = 300;
const defaultTimeoutS = (hasUI: boolean): number | undefined => {
	if (CONFIGURED_TIMEOUT_S !== undefined) return CONFIGURED_TIMEOUT_S > 0 ? CONFIGURED_TIMEOUT_S : undefined;
	return hasUI ? undefined : HEADLESS_DEFAULT_TIMEOUT_S;
};
const timeoutDefaultLabel =
	CONFIGURED_TIMEOUT_S === undefined
		? `default: none in interactive runs, ${HEADLESS_DEFAULT_TIMEOUT_S}s in non-interactive runs`
		: CONFIGURED_TIMEOUT_S === 0
			? "default: none"
			: `default: ${CONFIGURED_TIMEOUT_S}s`;
const timeoutPolicy =
	CONFIGURED_TIMEOUT_S === undefined
		? `A command is stopped after ${HEADLESS_DEFAULT_TIMEOUT_S}s in non-interactive runs and has no default timeout in interactive runs unless timeout is set.`
		: CONFIGURED_TIMEOUT_S === 0
			? "There is no default timeout unless timeout is set."
			: `A command is stopped after ${CONFIGURED_TIMEOUT_S}s unless timeout is set.`;
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", 12_000);
const OUTPUT_DIR = process.env.OPPI_OUTPUT_DIR || "/tmp/oppi-output";
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = 3_000;

// ---------------------------------------------------------------------------------------------
// Extra system guidance (appended to Pi's native prompt)
// ---------------------------------------------------------------------------------------------

export function systemGuidance(hasUI: boolean): string {
	return [
		hasUI
			? "Work until the task is fully done, verify the result, then reply with a short summary. If a blocking ambiguity remains, ask the user instead of guessing."
			: "No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.",
		"Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.",
	].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

/** Mirror Pi's built-in bash structured output so codemode scripts get the same shape. */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" })),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

function structuredOutput(text: string, maxBytes: number): { content: string; truncated: boolean } {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return { content: text, truncated: false };
	const headBytes = Math.floor(maxBytes / 2);
	const tailBytes = maxBytes - headBytes;
	const head = bytes.subarray(0, headBytes);
	const tail = bytes.subarray(bytes.length - tailBytes);
	const headText = new TextDecoder().decode(head, { stream: true });
	let tailStart = 0;
	while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++;
	const tailText = new TextDecoder().decode(tail.subarray(tailStart));
	return {
		content: `${headText}\n\n[... ${bytes.length - headBytes - tailBytes} bytes omitted ...]\n\n${tailText}`,
		truncated: true,
	};
}

export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask

/** Pids in process group `pgid` (Linux: /proc; elsewhere: ps). */
function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

/**
 * A process the shell started with `&`: a non-interactive shell runs asynchronous commands with
 * SIGINT ignored, and an ignored signal stays ignored across exec. (Linux only; elsewhere: false.)
 */
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

const signal = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

/** Stop the foreground part of a command: SIGINT to the group (background jobs ignore it), then SIGKILL what is left of the foreground. */
async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	signal(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
	signal(pgid, "SIGKILL"); // the shell itself
}

let runCounter = 0;

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	output: string;
	outputFile: string;
}

async function runShell(command: string, cwd: string, timeoutS: number | undefined, abort?: AbortSignal): Promise<ShellRun> {
	mkdirSync(OUTPUT_DIR, { recursive: true });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps the descriptor can
	// write to it forever without blocking this call or getting SIGPIPE when the call returns.
	const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env: process.env });
	closeSync(fd);
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pgid = child.pid as number;
	const timer =
		timeoutS === undefined
			? undefined
			: setTimeout(() => {
					timedOut = true;
					void stopForeground(pgid, () => exited);
				}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		signal(-pgid, "SIGKILL");
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	try {
		const { code, sig } = await done;
		const size = statSync(outputFile).size;
		const buffer = Buffer.alloc(size);
		const readFd = openSync(outputFile, "r");
		try {
			// only what was written up to now: background jobs may keep appending
			let offset = 0;
			while (offset < size) {
				const n = readSync(readFd, buffer, offset, size - offset, offset);
				if (n <= 0) break;
				offset += n;
			}
		} finally {
			closeSync(readFd);
		}
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			output: buffer.toString("utf8"),
			outputFile,
		};
	} finally {
		if (timer) clearTimeout(timer);
		abort?.removeEventListener("abort", onAbort);
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (${timeoutDefaultLabel})` })),
});

function bashTool() {
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. ${timeoutPolicy} Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 &; they keep running after the call returns and after you finish. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Run bash commands",
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		prepareArguments: (args: unknown) => {
			const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id: string, params: { command: string; timeout?: number }, abort: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd?: string; hasUI?: boolean } | undefined) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (${timeoutDefaultLabel}, max ${MAX_TIMEOUT_S}).`);
			}
			const hasUI = ctx?.hasUI ?? Boolean(process.stdout.isTTY);
			const timeoutS = requested !== undefined ? Math.min(requested, MAX_TIMEOUT_S) : defaultTimeoutS(hasUI);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			const run = await runShell(params.command, cwd, timeoutS, abort);
			const structured = structuredOutput(run.output, STRUCTURED_OUTPUT_MAX_BYTES);
			let fullPath: string | undefined;
			let fullOutputError: string | undefined;
			let output = collapseCarriageReturns(run.output);
			if (output.length > MAX_OUTPUT_CHARS || structured.truncated) {
				fullPath = run.outputFile.replace(/\.log$/, ".full.log");
				try {
					copyFileSync(run.outputFile, fullPath); // a snapshot: background jobs may still append to the original
				} catch (err) {
					fullPath = undefined;
					fullOutputError = err instanceof Error ? err.message : String(err);
				}
			}
			try {
				unlinkSync(run.outputFile);
			} catch {}
			output = truncateMiddle(output, MAX_OUTPUT_CHARS, fullPath).text;
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut)
				notes.push(
					`[timed out after ${formatSeconds(timeoutS ?? 0)}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			else if (run.exitCode !== 0) notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			const exitCode = run.exitCode ?? (run.signal ? 128 + ((osConstants.signals as Record<string, number>)[run.signal] ?? 0) : 1);
			const structuredContent = {
				output: structured.content,
				truncated: structured.truncated,
				...(structured.truncated && fullPath ? { full_output_path: fullPath } : {}),
				...(structured.truncated && fullOutputError ? { full_output_error: fullOutputError } : {}),
				exit_code: exitCode,
				wall_time_seconds: Math.round(run.seconds * 10) / 10,
			};
			return {
				content: [{ type: "text" as const, text }],
				details: {
					exitCode: run.exitCode,
					timedOut: run.timedOut,
					seconds: run.seconds,
					fullOutputPath: fullPath,
					...(fullOutputError ? { fullOutputError } : {}),
				},
				structuredContent,
				isError: run.aborted || run.timedOut || exitCode !== 0,
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs("read", alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result = await base.execute(id, params, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				block.type === "text" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
					: block,
			);
			return { ...result, content };
		},
	};
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
});

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }) as Record<string, any>;
			if (Array.isArray(out?.edits))
				out.edits = out.edits.map((e: unknown) => alias(e, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }));
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const diff: string = result.details?.diff ?? "";
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = params.edits?.length ?? 1;
			return { ...result, content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}` }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			requireArgs("write", alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

export default function oppi(pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(bashTool() as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	pi.on("before_agent_start", (event: any, ctx: any) => {
		const options = event.systemPromptOptions;
		if (!options) return;
		const hasUI = ctx?.hasUI ?? Boolean(process.stdout.isTTY);
		options.appendSystemPrompt = [options.appendSystemPrompt, systemGuidance(hasUI)].filter(Boolean).join("\n\n");
	});
}
