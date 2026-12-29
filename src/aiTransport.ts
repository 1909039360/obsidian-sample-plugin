import { requestUrl } from "obsidian";
import * as http from "http";
import * as https from "https";

/**
 * 很多企业内部网关（例如 istio-envoy 前面的 LLM 代理）不会响应浏览器的 CORS 预检请求，
 * 在 Obsidian 渲染进程里用 window.fetch 发带 Authorization 头的 POST 会直接抛
 * TypeError: Failed to fetch。桌面端 Obsidian 带 Node runtime，用 Node 的 http/https
 * 发请求可以完全绕开 CORS，同时还能保留流式读取能力。
 */

interface RequireLikeWindow {
	require?: (moduleName: string) => unknown;
}

export class AiHttpError extends Error {
	readonly status: number;
	readonly detail: string;

	constructor(status: number, detail: string) {
		super(`API 请求失败: ${status}${detail ? ` - ${detail}` : ""}`);
		this.name = "AiHttpError";
		this.status = status;
		this.detail = detail;
	}
}

/** 把用户填写的 base URL 规范成可直接 POST 的 chat/completions 端点。 */
export function resolveChatEndpoint(baseUrl: string): string {
	const trimmed = (baseUrl ?? "").trim().replace(/\/+$/, "");
	if (!trimmed) {
		return trimmed;
	}

	if (/\/chat\/completions$/i.test(trimmed)) {
		return trimmed;
	}

	return `${trimmed}/chat/completions`;
}

/**
 * 部分企业网关把模型标识写在 URL 路径里（如 .../model/<id>/v1），
 * 此时如果在 body 里再传 model 字段，会被网关判成 Model not exist 而返回 404。
 * 命中这种路径时应当省略 body.model。
 */
export function shouldOmitModelField(endpoint: string): boolean {
	try {
		const { pathname } = new URL(endpoint);
		return /\/model\/[^/]+\//i.test(pathname);
	} catch {
		return false;
	}
}

/** 桌面端存在 Node runtime 时才走 Node 传输，移动端自动降级。 */
export function isNodeRequestAvailable(): boolean {
	const nodeWindow = window as unknown as RequireLikeWindow;
	return typeof nodeWindow.require === "function";
}

const TLS_ERROR_CODES = new Set([
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"CERT_UNTRUSTED",
	"CERT_HAS_EXPIRED",
]);

/** 把 Node 的证书错误翻译成用户能照着操作的提示。 */
function describeTlsError(error: Error & { code?: string }): Error {
	if (error.code && TLS_ERROR_CODES.has(error.code)) {
		return new Error(
			`TLS 证书校验失败 (${error.code})：Node 不读取 Windows 系统证书库，企业内网网关的私有 CA 无法被校验。` +
			`请在插件设置 → AI 配置中开启「跳过 TLS 证书校验」，或改用受信任的公网端点。`
		);
	}

	return error;
}

/** 用 Node http(s) 发起流式请求，跳过浏览器 CORS 预检。 */
export function requestChatCompletionStream(
	url: string,
	headers: Record<string, string>,
	body: string,
	options?: { rejectUnauthorized?: boolean }
): { onText: (handler: (chunk: string) => void) => Promise<void> } {
	let textHandler: (chunk: string) => void = () => undefined;

	const done = new Promise<void>((resolve, reject) => {
		let target: URL;
		try {
			target = new URL(url);
		} catch {
			reject(new Error(`无效的请求地址: ${url}`));
			return;
		}

		const client = (target.protocol === "http:" ? http : https) as typeof https;
		const payload = Buffer.from(body, "utf-8");
		const request = client.request(
			{
				protocol: target.protocol,
				hostname: target.hostname,
				port: target.port || undefined,
				path: `${target.pathname}${target.search}`,
				method: "POST",
				// 企业内网网关常使用私有 CA，Node 不读系统证书库，只能显式放开校验。
				rejectUnauthorized: options?.rejectUnauthorized ?? true,
				headers: {
					...headers,
					"Content-Length": String(payload.byteLength),
				},
			},
			(response) => {
				const status = response.statusCode ?? 0;
				response.setEncoding("utf-8");

				if (status < 200 || status >= 300) {
					let errorBody = "";
					response.on("data", (chunk: string) => {
						errorBody += chunk;
					});
					response.on("end", () => {
						reject(new AiHttpError(status, errorBody.slice(0, 2000)));
					});
					return;
				}

				response.on("data", (chunk: string) => textHandler(chunk));
				response.on("end", () => resolve());
			}
		);

		request.on("error", (error: Error & { code?: string }) => reject(describeTlsError(error)));
		request.write(payload);
		request.end();
	});

	return {
		onText: (handler: (chunk: string) => void) => {
			textHandler = handler;
			return done;
		},
	};
}

export interface SingleShotResult {
	content: string;
	reasoning: string;
	raw: unknown;
}

/**
 * 一次性（非流式）请求，使用 Obsidian 的 requestUrl，天然不受 CORS 限制。
 * 用于移动端降级，以及压缩/标题修复这类不需要流式的后台调用。
 */
export async function requestChatCompletionOnce(
	url: string,
	headers: Record<string, string>,
	body: string
): Promise<SingleShotResult> {
	const response = await requestUrl({
		url,
		method: "POST",
		headers,
		body,
		throw: false,
	});

	if (response.status < 200 || response.status >= 300) {
		throw new AiHttpError(response.status, response.text.slice(0, 2000));
	}

	let raw: unknown;
	try {
		raw = response.json;
	} catch {
		throw new Error("接口返回的不是合法 JSON");
	}

	const choices = (raw as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> })
		?.choices;
	const message = choices?.[0]?.message;

	return {
		content: message?.content ?? "",
		reasoning: message?.reasoning_content ?? "",
		raw,
	};
}
