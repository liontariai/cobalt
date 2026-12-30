import { Hono } from "hono/tiny";
import { AuthError, makeAuthedCTX, type CTX } from "../context";

export type LeafCoerce = "string" | "number" | "boolean";
export type BinaryCoerce = "file" | "blob" | "uint8array" | "arraybuffer";
export type ArgCoerce = LeafCoerce | "json" | "deepObject" | BinaryCoerce;
export type BinaryKind = "File" | "Blob" | "Uint8Array" | "ArrayBuffer";

export type RESTArgsMeta = Record<
    string,
    {
        index: number | string;
        coerce: ArgCoerce;
        fields?: Record<string, LeafCoerce>;
        isList?: boolean;
        required?: boolean;
    }
>;

export type RESTRequestOptions =
    | { kind: "json"; mediaType?: string }
    | { kind: "multipart"; mediaType?: string }
    | {
          kind: "binary";
          mediaType: string;
          binaryKind: BinaryKind;
          index: number;
          required?: boolean;
      }
    | {
          kind: "text";
          mediaType: string;
          index: number;
          required?: boolean;
      };

export type RESTResponseOptions =
    | { kind: "json"; mediaType?: string }
    | { kind: "text"; mediaType: string }
    | { kind: "binary"; mediaType: string; explicitMediaType?: boolean }
    | { kind: "response" }
    | { kind: "empty" };

export type RESTMediaOptions = {
    request?: RESTRequestOptions;
    response?: RESTResponseOptions;
};

export type RESTMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RESTCtxFactory = (
    req: Request,
) =>
    | Promise<(Partial<CTX> & Record<string, unknown>) | undefined | void>
    | (Partial<CTX> & Record<string, unknown>)
    | undefined
    | void;

export type RESTRouteHandler = (req: Request, ctx: CTX) => Promise<Response>;

export type RESTRoute = {
    method: RESTMethod;
    path: string;
    handler: RESTRouteHandler;
};

export type RESTApp = {
    fetch: (req: Request) => Promise<Response | undefined>;
    app: Hono;
};

class BadRequestError extends Error {
    public readonly status = 400;

    constructor(message: string) {
        super(message);
        this.name = "BadRequestError";
    }
}

const missResponses = new WeakSet<Response>();

const normalizeMediaType = (value: string): string =>
    value.split(";")[0]!.trim().toLowerCase();

const baseContentType = (req: Request): string => {
    const raw = req.headers.get("content-type");
    return raw ? normalizeMediaType(raw) : "";
};

const mediaTypeMatches = (actual: string, expected: string): boolean => {
    const normExpected = normalizeMediaType(expected);
    if (!actual) return false;
    if (actual === normExpected) return true;
    if (normExpected.endsWith("/*")) {
        const prefix = normExpected.slice(0, -1);
        return actual.startsWith(prefix);
    }
    return false;
};

const isJsonMediaType = (mediaType: string): boolean =>
    mediaType === "application/json" || mediaType.endsWith("+json");

const filenameFromContentDisposition = (header: string | null): string => {
    if (!header) return "upload";
    const starMatch = header.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (starMatch?.[1]) {
        try {
            return decodeURIComponent(starMatch[1].trim());
        } catch {
            return starMatch[1].trim();
        }
    }
    const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch?.[1]) return quotedMatch[1];
    const plainMatch = header.match(/filename\s*=\s*([^;\r\n]+)/i);
    if (plainMatch?.[1]) return plainMatch[1].trim();
    return "upload";
};

const parseQuery = (req: Request): Record<string, string> => {
    const query: Record<string, string> = {};
    const { searchParams } = new URL(req.url);
    for (const [key, value] of searchParams.entries()) {
        if (!(key in query)) {
            query[key] = value;
        }
    }
    return query;
};

const parseJsonBody = async (
    req: Request,
    expectedMediaType = "application/json",
): Promise<Record<string, unknown>> => {
    const actual = baseContentType(req);
    if (
        actual &&
        !isJsonMediaType(actual) &&
        !mediaTypeMatches(actual, expectedMediaType)
    ) {
        throw new BadRequestError(
            `Unsupported Content-Type "${actual}", expected "${normalizeMediaType(expectedMediaType)}"`,
        );
    }

    const text = await req.text();
    if (text.trim() === "") return {};

    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new BadRequestError("Invalid JSON request body");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new BadRequestError("Request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
};

const convertBlobToBinary = async (
    blob: Blob,
    coerce: BinaryCoerce,
    fallbackName: string,
): Promise<File | Blob | Uint8Array | ArrayBuffer> => {
    if (coerce === "file") {
        if (typeof File !== "undefined" && blob instanceof File) {
            return blob;
        }
        return new File([await blob.arrayBuffer()], fallbackName, {
            type: blob.type || "application/octet-stream",
        });
    }
    if (coerce === "blob") {
        return blob;
    }
    const buf = await blob.arrayBuffer();
    if (coerce === "arraybuffer") {
        return buf;
    }
    return new Uint8Array(buf);
};

const isBinaryCoerce = (coerce: ArgCoerce): coerce is BinaryCoerce =>
    coerce === "file" ||
    coerce === "blob" ||
    coerce === "uint8array" ||
    coerce === "arraybuffer";

const jsonResponse = (
    data: unknown,
    status = 200,
    contentType = "application/json",
): Response =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": contentType },
    });

const coerceTextValue = (
    value: string | undefined,
    coerce: ArgCoerce,
    argName: string,
    sourceLabel: string,
): unknown => {
    if (value === undefined) return undefined;
    if (value === "" && coerce !== "string") return undefined;

    if (coerce === "string") return value;
    if (coerce === "number") {
        if (value.trim() === "") {
            throw new BadRequestError(
                `Invalid number for ${sourceLabel} "${argName}"`,
            );
        }
        const num = Number(value);
        if (Number.isNaN(num) || !Number.isFinite(num)) {
            throw new BadRequestError(
                `Invalid number for ${sourceLabel} "${argName}": ${JSON.stringify(value)}`,
            );
        }
        return num;
    }
    if (coerce === "boolean") {
        if (value === "true") return true;
        if (value === "false") return false;
        throw new BadRequestError(
            `Invalid boolean for ${sourceLabel} "${argName}": ${JSON.stringify(value)}`,
        );
    }
    try {
        return JSON.parse(value);
    } catch {
        throw new BadRequestError(
            `Invalid JSON for ${sourceLabel} "${argName}"`,
        );
    }
};

const parseMultipartBody = async (
    req: Request,
    argsMeta: RESTArgsMeta,
    argsInOrder: unknown[],
): Promise<void> => {
    const actual = baseContentType(req);
    if (actual !== "multipart/form-data") {
        throw new BadRequestError(
            `Unsupported Content-Type "${actual || "(none)"}", expected "multipart/form-data"`,
        );
    }

    let formData: FormData;
    try {
        formData = await req.formData();
    } catch {
        throw new BadRequestError("Invalid multipart/form-data request body");
    }

    for (const argName in argsMeta) {
        const meta = argsMeta[argName]!;
        const idx = meta.index as number;

        if (isBinaryCoerce(meta.coerce)) {
            if (meta.isList) {
                const entries = formData.getAll(argName);
                if (entries.length === 0) {
                    argsInOrder[idx] = meta.required ? [] : undefined;
                    continue;
                }
                const converted: unknown[] = [];
                for (const entry of entries) {
                    if (typeof entry === "string") {
                        throw new BadRequestError(
                            `Expected file upload for multipart field "${argName}"`,
                        );
                    }
                    converted.push(
                        await convertBlobToBinary(entry, meta.coerce, argName),
                    );
                }
                argsInOrder[idx] = converted;
            } else {
                const entry = formData.get(argName);
                if (entry === null) {
                    if (meta.required) {
                        throw new BadRequestError(
                            `Missing required file field "${argName}"`,
                        );
                    }
                    argsInOrder[idx] = undefined;
                    continue;
                }
                if (typeof entry === "string") {
                    throw new BadRequestError(
                        `Expected file upload for multipart field "${argName}"`,
                    );
                }
                argsInOrder[idx] = await convertBlobToBinary(
                    entry,
                    meta.coerce,
                    argName,
                );
            }
        } else {
            const entry = formData.get(argName);
            if (entry === null) {
                argsInOrder[idx] = undefined;
                continue;
            }
            if (typeof entry !== "string") {
                throw new BadRequestError(
                    `Expected text field for multipart parameter "${argName}"`,
                );
            }
            argsInOrder[idx] = coerceTextValue(
                entry,
                meta.coerce,
                argName,
                "multipart field",
            );
        }
    }
};

const parseBinaryBody = async (
    req: Request,
    opt: Extract<RESTRequestOptions, { kind: "binary" }>,
): Promise<File | Blob | Uint8Array | ArrayBuffer> => {
    const actual = baseContentType(req);
    const expected = normalizeMediaType(opt.mediaType);

    if (expected === "application/octet-stream") {
        if (actual && !mediaTypeMatches(actual, expected)) {
            throw new BadRequestError(
                `Unsupported Content-Type "${actual}", expected "${expected}"`,
            );
        }
    } else if (!mediaTypeMatches(actual, expected)) {
        throw new BadRequestError(
            `Unsupported Content-Type "${actual || "(none)"}", expected "${expected}"`,
        );
    }

    const buf = await req.arrayBuffer();
    const mime = actual || expected;
    if (opt.binaryKind === "ArrayBuffer") {
        return buf;
    }
    if (opt.binaryKind === "Uint8Array") {
        return new Uint8Array(buf);
    }
    if (opt.binaryKind === "Blob") {
        return new Blob([buf], { type: mime });
    }
    const filename = filenameFromContentDisposition(
        req.headers.get("content-disposition"),
    );
    return new File([buf], filename, { type: mime });
};

const parseTextBody = async (
    req: Request,
    opt: Extract<RESTRequestOptions, { kind: "text" }>,
): Promise<string> => {
    const actual = baseContentType(req);
    const expected = normalizeMediaType(opt.mediaType);
    const matches =
        expected === "text/plain"
            ? actual.startsWith("text/")
            : mediaTypeMatches(actual, expected);
    if (!matches) {
        throw new BadRequestError(
            `Unsupported Content-Type "${actual || "(none)"}", expected "${expected}"`,
        );
    }
    return await req.text();
};

const serializeResult = (
    result: unknown,
    responseOpt?: RESTResponseOptions,
): Response => {
    if (result instanceof Response) {
        return result;
    }
    if (result === undefined) {
        return new Response(null, { status: 204 });
    }
    if (result instanceof Blob) {
        const contentType =
            responseOpt?.kind === "binary" && responseOpt.explicitMediaType
                ? responseOpt.mediaType
                : result.type ||
                  (responseOpt?.kind === "binary"
                      ? responseOpt.mediaType
                      : "application/octet-stream");
        return new Response(result, {
            status: 200,
            headers: { "Content-Type": contentType },
        });
    }
    if (result instanceof ArrayBuffer) {
        const contentType =
            responseOpt?.kind === "binary"
                ? responseOpt.mediaType
                : "application/octet-stream";
        return new Response(result, {
            status: 200,
            headers: { "Content-Type": contentType },
        });
    }
    if (ArrayBuffer.isView(result)) {
        const contentType =
            responseOpt?.kind === "binary"
                ? responseOpt.mediaType
                : "application/octet-stream";
        const bytes = new Uint8Array(result.byteLength);
        bytes.set(
            new Uint8Array(
                result.buffer,
                result.byteOffset,
                result.byteLength,
            ),
        );
        return new Response(bytes, {
            status: 200,
            headers: { "Content-Type": contentType },
        });
    }
    if (responseOpt?.kind === "text") {
        const mediaType = responseOpt.mediaType;
        const contentType = mediaType.toLowerCase().includes("charset=")
            ? mediaType
            : `${mediaType}; charset=utf-8`;
        return new Response(String(result), {
            status: 200,
            headers: { "Content-Type": contentType },
        });
    }
    const contentType =
        responseOpt?.kind === "json" && responseOpt.mediaType
            ? responseOpt.mediaType
            : "application/json";
    return jsonResponse(result, 200, contentType);
};

/** OAS deepObject: `filter[name]=Ada&filter[minAge]=30` on a flat query map. */
const readDeepObject = (
    rawArgs: Record<string, string>,
    argName: string,
    fields: Record<string, LeafCoerce>,
): Record<string, unknown> | undefined => {
    const prefix = `${argName}[`;
    const obj: Record<string, unknown> = {};
    let found = false;
    for (const [key, value] of Object.entries(rawArgs)) {
        if (!key.startsWith(prefix) || !key.endsWith("]")) continue;
        const fieldName = key.slice(prefix.length, -1);
        if (!fieldName || fieldName.includes("[") || fieldName.includes("]")) {
            continue;
        }
        const coerce = fields[fieldName];
        if (!coerce) continue;
        found = true;
        obj[fieldName] = coerceTextValue(
            value,
            coerce,
            `${argName}[${fieldName}]`,
            "query parameter",
        );
    }
    return found ? obj : undefined;
};

export const makeRESTResolverFn = <T, A extends any[]>(
    fn: (...args: A) => T,
    argsMeta: RESTArgsMeta = {},
    method: RESTMethod = "GET",
    mediaOptions?: RESTMediaOptions,
): RESTRouteHandler => {
    const isQueryMethod = method === "GET" || method === "DELETE";

    return async (req: Request, ctx: CTX) => {
        try {
            const that = await makeAuthedCTX(ctx);

            const argCount = Math.max(
                Object.keys(argsMeta).length,
                mediaOptions?.request &&
                    (mediaOptions.request.kind === "binary" ||
                        mediaOptions.request.kind === "text")
                    ? mediaOptions.request.index + 1
                    : 0,
            );
            const argsInOrder = Array.from({ length: argCount });

            if (isQueryMethod) {
                const rawArgs = parseQuery(req);
                for (const argName in argsMeta) {
                    const meta = argsMeta[argName]!;
                    argsInOrder[meta.index as number] =
                        meta.coerce === "deepObject"
                            ? readDeepObject(
                                  rawArgs,
                                  argName,
                                  meta.fields ?? {},
                              )
                            : coerceTextValue(
                                  rawArgs[argName],
                                  meta.coerce,
                                  argName,
                                  "query parameter",
                              );
                }
            } else {
                const requestOpt = mediaOptions?.request;
                if (requestOpt?.kind === "multipart") {
                    await parseMultipartBody(req, argsMeta, argsInOrder);
                } else if (requestOpt?.kind === "binary") {
                    argsInOrder[requestOpt.index] = await parseBinaryBody(
                        req,
                        requestOpt,
                    );
                } else if (requestOpt?.kind === "text") {
                    argsInOrder[requestOpt.index] = await parseTextBody(
                        req,
                        requestOpt,
                    );
                } else if (
                    Object.keys(argsMeta).length > 0 ||
                    requestOpt?.kind === "json"
                ) {
                    const rawArgs = await parseJsonBody(
                        req,
                        requestOpt?.mediaType,
                    );
                    for (const argName in argsMeta) {
                        const meta = argsMeta[argName]!;
                        argsInOrder[meta.index as number] = rawArgs[argName];
                    }
                }
            }

            const result = await fn.bind(that)(...(argsInOrder as A));
            return serializeResult(result, mediaOptions?.response);
        } catch (e) {
            if (e instanceof AuthError) {
                return jsonResponse({ message: e.message }, 401);
            }
            if (e instanceof BadRequestError) {
                return jsonResponse({ message: e.message }, 400);
            }
            const message = e instanceof Error ? e.message : String(e);
            return jsonResponse({ message }, 500);
        }
    };
};

export const createRestHandler = (
    routes: RESTRoute[],
    ctxFactory: RESTCtxFactory,
): RESTApp => {
    const app = new Hono({ strict: false });

    for (const route of routes) {
        app.on(route.method, route.path, async (c) => {
            const rawCtx = await ctxFactory(c.req.raw);
            const ctx: CTX = {
                headers: c.req.raw.headers,
                __cobalt: undefined as unknown as CTX["__cobalt"],
                ...(rawCtx ?? {}),
            };
            return route.handler(c.req.raw, ctx);
        });
    }

    app.notFound(() => {
        const miss = new Response(null, { status: 404 });
        missResponses.add(miss);
        return miss;
    });

    const fetch = async (req: Request): Promise<Response | undefined> => {
        const resp = await app.fetch(req);
        if (missResponses.has(resp)) return undefined;
        return resp;
    };

    return { fetch, app };
};
