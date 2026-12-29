import type { App, TFile } from "obsidian";
import type { DocumentContextItem } from "./documentContext/types";

/** 可直接塞进 OpenAI-compatible 多模态 content 的图片分片。 */
export interface ContextImagePart {
	/** 供模型对齐的图片名（同时用于日志，避免把 base64 写进日志）。 */
	name: string;
	mime: string;
	/** 纯 base64，不含 data: 前缀。 */
	data: string;
}

export interface CollectContextImagesResult {
	images: ContextImagePart[];
	/** 找到但被跳过的图片（体积超限 / 读取失败 / 非图片）。 */
	skipped: string[];
}

const WIKI_EMBED_PATTERN = /!\[\[([^\]\n]+)\]\]/g;
const MD_EMBED_PATTERN = /!\[[^\]\n]*\]\(([^)\n]+)\)/g;

const MIME_BY_EXTENSION: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	bmp: "image/bmp",
	svg: "image/svg+xml",
};

const DEFAULT_MAX_IMAGES = 6;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/** 从 Markdown 正文里按出现顺序提取图片引用（wiki 嵌入 + 标准 Markdown 图片）。 */
export function extractImageLinks(content: string): string[] {
	const links: string[] = [];
	const seen = new Set<string>();

	const push = (raw: string | undefined) => {
		if (!raw) {
			return;
		}

		// wiki 嵌入可能带 |尺寸 或 #子路径，统一截断；Markdown 链接可能带空格包裹或 title。
		let link = raw.split("|")[0]?.split("#")[0]?.trim() ?? "";
		link = link.replace(/^<|>$/g, "").trim();
		if (!link || seen.has(link)) {
			return;
		}

		seen.add(link);
		links.push(link);
	};

	for (const match of content.matchAll(WIKI_EMBED_PATTERN)) {
		push(match[1]);
	}

	for (const match of content.matchAll(MD_EMBED_PATTERN)) {
		push(match[1]);
	}

	return links;
}

function getFileExtension(path: string): string {
	const lastDot = path.lastIndexOf(".");
	if (lastDot < 0 || lastDot === path.length - 1) {
		return "";
	}

	return path.slice(lastDot + 1).toLowerCase();
}

/** 把笔记里的图片引用解析成 vault 中的真实文件。 */
export function resolveImageFile(app: App, link: string, sourcePath: string): TFile | null {
	if (!link || /^[a-z]+:\/\//i.test(link)) {
		return null;
	}

	const extension = getFileExtension(link);
	if (!MIME_BY_EXTENSION[extension]) {
		return null;
	}

	let decoded = link;
	try {
		decoded = decodeURI(link);
	} catch {
		// 保留原始字符串，Obsidian 的链接解析可以处理大部分未编码路径。
	}

	const linked = app.metadataCache.getFirstLinkpathDest(decoded, sourcePath);
	if (linked) {
		return linked;
	}

	const direct = app.vault.getAbstractFileByPath(decoded);
	return direct && "extension" in direct ? (direct as TFile) : null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	const chunkSize = 0x8000;
	let binary = "";

	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
	}

	return btoa(binary);
}

/**
 * 收集文档上下文中内嵌的图片，转成可直接发送给多模态模型的分片。
 * 只处理图片类扩展名，超过体积上限的图片会被跳过，避免请求体过大被网关拒绝。
 */
export async function collectContextImages(
	app: App,
	items: DocumentContextItem[],
	options?: { maxImages?: number; maxBytes?: number }
): Promise<CollectContextImagesResult> {
	const maxImages = options?.maxImages ?? DEFAULT_MAX_IMAGES;
	const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
	const images: ContextImagePart[] = [];
	const skipped: string[] = [];
	const seenPaths = new Set<string>();

	for (const item of items) {
		if (images.length >= maxImages) {
			break;
		}

		for (const link of extractImageLinks(item.content)) {
			if (images.length >= maxImages) {
				break;
			}

			const file = resolveImageFile(app, link, item.filePath);
			if (!file || seenPaths.has(file.path)) {
				continue;
			}

			seenPaths.add(file.path);

			if (file.stat.size > maxBytes) {
				skipped.push(file.name);
				continue;
			}

			try {
				const buffer = await app.vault.readBinary(file);
				const extension = file.extension.toLowerCase();
				images.push({
					name: file.name,
					mime: MIME_BY_EXTENSION[extension] ?? "image/jpeg",
					data: arrayBufferToBase64(buffer),
				});
			} catch (error) {
				console.error(`[ContextImage] 读取图片失败: ${file.path}`, error);
				skipped.push(file.name);
			}
		}
	}

	return { images, skipped };
}
