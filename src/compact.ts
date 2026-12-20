export interface CompactConfig {
	enabled: boolean;
	streamingPreview: boolean;
}

export const DEFAULT_COMPACT_CONFIG: CompactConfig = {
	enabled: false,
	streamingPreview: true,
};

export function parseCompactConfig(raw: unknown): CompactConfig {
	if (raw === undefined || raw === false) return { ...DEFAULT_COMPACT_CONFIG };
	if (raw === true) return { enabled: true, streamingPreview: true };
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ...DEFAULT_COMPACT_CONFIG };
	}
	const obj = raw as Record<string, unknown>;
	return {
		enabled: obj.enabled === false ? false : true,
		streamingPreview: obj.streamingPreview === false ? false : true,
	};
}

export type CompactAction = "on" | "off" | "toggle";

export function resolveCompactArg(input: string): CompactAction | undefined {
	switch (input.trim().toLowerCase()) {
		case "":
		case "toggle":
			return "toggle";
		case "on":
		case "true":
		case "1":
		case "enable":
		case "enabled":
			return "on";
		case "off":
		case "false":
		case "0":
		case "disable":
		case "disabled":
			return "off";
		default:
			return undefined;
	}
}
