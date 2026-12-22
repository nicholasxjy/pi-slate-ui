import { type Component, Container } from "@earendil-works/pi-tui";

// Pi 1.11 keeps plain containers nested instead of joining their lines at every level.
type ChildEntry =
	| { kind: "lines"; lines: readonly string[] }
	| { kind: "nested"; childLines: { height: number } };

export type ChildLinesLayout = {
	width: number;
	children: readonly Component[];
} & (
	| { lines: readonly string[]; parts: readonly (readonly string[])[] }
	| { height: number; entries: readonly ChildEntry[] }
);

export function getChildLines(container: Container, width: number): ChildLinesLayout | undefined {
	const layout = (container as unknown as { childLines?: ChildLinesLayout }).childLines;
	if (layout?.width !== width || !Array.isArray(layout.children)) return undefined;
	if ("entries" in layout) {
		if (Array.isArray(layout.entries) && Number.isInteger(layout.height)) return layout;
	} else if (Array.isArray(layout.parts) && Array.isArray(layout.lines)) {
		return layout;
	}
	return undefined;
}

// Only leaf components render prompts. For nested containers we just need the row offset.
export function childLinesOrHeight(layout: ChildLinesLayout, index: number): readonly string[] | number | undefined {
	if ("parts" in layout) return layout.parts[index];
	const entry = layout.entries[index];
	return entry?.kind === "nested" ? entry.childLines?.height : entry?.lines;
}

export function cachedContainerHeight(component: Component, width: number): number | undefined {
	if (!(component instanceof Container)) return undefined;
	const cached = getChildLines(component, width);
	if (!cached || cached.children.length !== component.children.length) return undefined;
	if (component.children.some((child, index) => child !== cached.children[index])) return undefined;
	return "height" in cached ? cached.height : cached.lines.length;
}
