import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getPackageDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { titleText, type ToolActivity } from "./tool-activity.ts";

const COALESCE_MS = 100;
const SUMMARY_HOLD_MS = 500;

type Candidate = { text: string; kind: "idle" | "phase" | "summary" };
type TitleTerminal = Pick<Terminal, "setTitle">;

// Pi exports getPackageDir but not APP_TITLE. Mirror its piConfig.name fallback.
export function readAppTitle(packageDir = getPackageDir()): string {
	try {
		const manifest = readFileSync(join(packageDir, "package.json"), "utf8").replace(/^\uFEFF/, "");
		const name = JSON.parse(manifest)?.piConfig?.name;
		if (typeof name === "string" && name) return name;
	} catch {
		// A standalone installation may have no readable manifest.
	}
	return "π";
}

let appTitle: string | undefined;

export function createTerminalTitle(ctx: Pick<ExtensionContext, "ui" | "sessionManager">, prefix = appTitle ??= readAppTitle()) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let coalesceUntil: number | undefined;
	let requested: Candidate | undefined;
	let shown: Candidate | undefined;
	let summarySince = -Infinity;
	let guard: { terminal: TitleTerminal; release: () => void } | undefined;

	function nativeTitle() {
		const name = ctx.sessionManager.getSessionName();
		const cwd = basename(ctx.sessionManager.getCwd());
		return name ? `${prefix} - ${name} - ${cwd}` : `${prefix} - ${cwd}`;
	}

	// Pi writes its native title after binding extensions, on rename, and after
	// the Windows package check. These writes can precede or omit session events.
	function guardTerminal(terminal: TitleTerminal) {
		if (guard?.terminal === terminal) return;
		guard?.release();
		const original = terminal.setTitle;
		function setTitle(this: TitleTerminal, title: string) {
			original.call(this, shown && title !== shown.text && title === nativeTitle() ? shown.text : title);
		}
		terminal.setTitle = setTitle;
		guard = {
			terminal,
			release() {
				if (terminal.setTitle === setTitle) terminal.setTitle = original;
			},
		};
	}

	function show(next: Candidate) {
		coalesceUntil = undefined;
		const changed = next.text !== shown?.text;
		// A phase and a summary can share text. Skip only the redundant terminal write.
		if (next.kind !== "summary") summarySince = -Infinity;
		else if (changed || shown?.kind !== "summary") summarySince = performance.now();
		shown = next;
		if (changed) ctx.ui.setTitle(next.text);
	}

	function update({ phase, summary }: Pick<ToolActivity, "phase" | "summary">) {
		const next: Candidate = summary ? { text: summary, kind: "summary" }
			: phase ? { text: titleText(phase) || "Working", kind: "phase" }
			: { text: "Working", kind: "idle" };
		if (next.text === requested?.text && next.kind === requested.kind) return;
		requested = next;
		clearTimeout(timer);
		// Keep the first deadline as parallel tools come and go. Only an idle
		// gap can extend it to give the previous summary time to be read.
		const now = performance.now();
		coalesceUntil ??= now + COALESCE_MS;
		const due = next.kind === "idle" ? Math.max(coalesceUntil, summarySince + SUMMARY_HOLD_MS) : coalesceUntil;
		if (next.text === shown?.text || now >= due || (summary && now - summarySince >= COALESCE_MS)) {
			show(next);
			return;
		}
		timer = setTimeout(() => show(next), due - now);
		timer.unref();
	}

	function restore() {
		guard?.release();
		guard = undefined;
		clearTimeout(timer);
		timer = undefined;
		coalesceUntil = undefined;
		requested = undefined;
		summarySince = -Infinity;
		if (!shown) return;
		shown = undefined;
		ctx.ui.setTitle(nativeTitle());
	}

	return {
		update,
		restore,
		guardTerminal,
		onSessionInfoChanged() {
			// Before the TUI mounts, a delayed rename must not clear our restoration state.
			if (!guard && shown) ctx.ui.setTitle(shown.text);
		},
	};
}
