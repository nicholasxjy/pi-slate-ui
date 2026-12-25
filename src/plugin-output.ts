import { CustomMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Spacer, Text, sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { componentPaddingX, hasPluginAlert, isInlineImageRow, isPassivePluginText, isPluginAlertText } from "./tool-body.ts";
import { singleLine, toolRowLayout } from "./tools.ts";

export const WORK_ENTRY = "pi-slate-ui:work-duration";

// Pi 1.8 mounts custom entries as Containers but does not export their class.
export function isPluginRecord(component: Component): component is Container {
	return component instanceof CustomMessageComponent ||
		(component instanceof Container && "entry" in component && "hasContent" in component);
}

function regionContent(component: Component): Component {
	// SAFETY: Pi's MouseRegion constructor stores the component passed to it in child.
	return component instanceof MouseRegion ? (component as unknown as { child: Component }).child : component;
}

/** Give a native plugin component the transcript's body column while keeping its own mouse target. */
class PluginOutput extends Container {
	private source?: readonly string[];
	private lines: string[] = [];
	private left = 0;
	private innerWidth = 0;
	private shift = 0;
	private bodyWidth = 0;
	private readonly content: Component;

	private readonly fullscreen: () => boolean;
	private readonly pad: () => number;

	constructor(component: Component, fullscreen: () => boolean, pad: () => number, content = regionContent(component)) {
		super();
		this.fullscreen = fullscreen;
		this.pad = pad;
		this.addChild(component);
		this.content = content;
	}

	override render(width: number): readonly string[] {
		if (width < 1) return [];
		const full = this.fullscreen();
		const layout = toolRowLayout(width, full, this.pad(), full ? "│" : "");
		const regularRail = !full && layout.bodyWidth > 2 ? 2 : 0;
		const left = layout.prefix.length + regularRail;
		const bodyWidth = layout.bodyWidth - regularRail;
		const inset = componentPaddingX(this.content) ?? 0;
		const shift = left - inset;
		this.innerWidth = bodyWidth + 2 * inset;
		const source = super.render(this.innerWidth);
		if (source === this.source && left === this.left && bodyWidth === this.bodyWidth && shift === this.shift) return this.lines;
		this.source = source;
		this.left = left;
		this.bodyWidth = bodyWidth;
		this.shift = shift;
		const prefix = " ".repeat(left);
		this.lines = source.map(line => {
			if (isInlineImageRow(line)) return prefix + line;
			const body = inset ? sliceByColumn(line, inset, Infinity) : line;
			return prefix + truncateToWidth(body, bodyWidth, "");
		});
		return this.lines;
	}

	override handleMouse(event: TuiMouseEvent) {
		if (event.x < this.left || event.x >= this.left + this.bodyWidth) return undefined;
		return super.handleMouse({ ...event, x: event.x - this.shift, width: this.innerWidth });
	}
}

/** Pi emits ui.notify as a direct Text child of the chat and may update that same instance. */
export function alignNotice(text: Text, fullscreen: () => boolean, pad: () => number): () => void {
	const { render } = text;
	const view = new PluginOutput({ render: width => render.call(text, width), invalidate() {} }, fullscreen, pad, text);
	text.render = width => view.render(width);
	return () => { text.render = render; };
}

/** Project current custom message and entry children, which Pi can replace between frames. */
export function alignPluginRecord(record: Container, theme: Theme, fullscreen: () => boolean, compact: () => boolean): () => void {
	const view = new Container();
	const wrappers = new WeakMap<Component, PluginOutput>();
	// Pi owns expansion for both record types, including Ctrl+O and restored entries.
	const host = record as unknown as {
		outputPad: number;
		_expanded?: boolean;
		setExpanded?(expanded: boolean): void;
		entry?: { customType: string; data?: { aborted?: boolean } };
		message?: { details?: unknown };
		box?: Component;
	};
	const pad = () => host.outputPad;
	let toggleRow = -1;
	let preview: { source: readonly string[]; first: number; title: string } | undefined;
	const { render, handleMouse } = record;
	record.render = width => {
		toggleRow = -1;
		const enabled = compact();
		const quiet = enabled && !host._expanded;
		const work = host.entry?.customType === WORK_ENTRY;
		if (quiet && work && !host.entry?.data?.aborted) return [];
		view.children = record.children.map(child => {
			if (child instanceof Spacer) return child;
			let wrapper = wrappers.get(child);
			if (!wrapper) {
				wrapper = new PluginOutput(child, fullscreen, pad);
				wrappers.set(child, wrapper);
			}
			return wrapper;
		});
		const lines = view.render(width);
		if (work || !enabled || !host.setExpanded || lines.length <= 2 ||
			hasPluginAlert(host.entry?.data ?? host.message?.details)) return lines;

		// Pi reuses the lines of unchanged children. Scan long plugin reports only once per layout.
		if (preview?.source !== lines) {
			const defaultBox = host.box && record.children.includes(host.box);
			const canFold = defaultBox
				? !lines.some(line => isInlineImageRow(line) || isPluginAlertText(line))
				: record.children.every(child => child instanceof Spacer || isPassivePluginText(child));
			let first = -1;
			let title = "";
			if (canFold) {
				// Pi's default box starts with the plugin label, followed by its message.
				for (let i = 0; i < lines.length; i++) {
					const line = singleLine(lines[i]);
					if (!line) continue;
					if (first < 0) {
						first = i;
						title = line;
						if (defaultBox) continue;
					} else title += ` ${line}`;
					break;
				}
			}
			preview = { source: lines, first, title };
		}
		if (preview.first < 0) return lines;
		toggleRow = quiet ? 1 : preview.first;
		if (!quiet) return lines;
		const margin = fullscreen() && width >= 12 ? "  " : "";
		return ["", truncateToWidth(margin + theme.fg("dim", `› ${preview.title} …`), width, "…")];
	};
	record.handleMouse = event => {
		if (event.type === "click" && event.button === "left" && event.y === toggleRow) {
			host.setExpanded?.(!host._expanded);
			return {
				handled: true,
				target: {
					component: record, originX: event.screenX - event.x, originY: event.screenY - event.y,
					width: event.width, height: event.height,
				},
			};
		}
		return view.handleMouse(event);
	};
	return () => { record.render = render; record.handleMouse = handleMouse; };
}
