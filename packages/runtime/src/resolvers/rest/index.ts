import { AuthError, makeAuthedCTX, type CTX } from "../context";

export type LeafCoerce = "string" | "number" | "boolean";
export type ArgCoerce = LeafCoerce | "json" | "deepObject";
export type RESTArgsMeta = Record<
    string,
    {
        index: number | string;
        coerce: ArgCoerce;
        fields?: Record<string, LeafCoerce>;
    }
>;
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
    match: (req: Request) => RESTRouteHandler | undefined;
};

class BadRequestError extends Error {
    public readonly status = 400;

    constructor(message: string) {
        super(message);
        this.name = "BadRequestError";
    }
}

const normalizePath = (pathname: string): string => {
    if (pathname.length > 1 && pathname.endsWith("/")) {
        return pathname.replace(/\/+$/, "") || "/";
    }
    return pathname;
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

const parseJsonBody = async (req: Request): Promise<Record<string, unknown>> => {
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

const jsonResponse = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
    });

const coerceQueryValue = (
    value: string | undefined,
    coerce: ArgCoerce,
    argName: string,
): unknown => {
    if (value === undefined) return undefined;
    if (value === "" && coerce !== "string") return undefined;

    if (coerce === "string") return value;
    if (coerce === "number") {
        if (value.trim() === "") {
            throw new BadRequestError(
                `Invalid number for query parameter "${argName}"`,
            );
        }
        const num = Number(value);
        if (Number.isNaN(num) || !Number.isFinite(num)) {
            throw new BadRequestError(
                `Invalid number for query parameter "${argName}": ${JSON.stringify(value)}`,
            );
        }
        return num;
    }
    if (coerce === "boolean") {
        if (value === "true") return true;
        if (value === "false") return false;
        throw new BadRequestError(
            `Invalid boolean for query parameter "${argName}": ${JSON.stringify(value)}`,
        );
    }
    try {
        return JSON.parse(value);
    } catch {
        throw new BadRequestError(
            `Invalid JSON for query parameter "${argName}"`,
        );
    }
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
        obj[fieldName] = coerceQueryValue(
            value,
            coerce,
            `${argName}[${fieldName}]`,
        );
    }
    return found ? obj : undefined;
};

export const makeRESTResolverFn = <T, A extends any[]>(
    fn: (...args: A) => T,
    argsMeta: RESTArgsMeta = {},
    method: RESTMethod = "GET",
): RESTRouteHandler => {
    const isQueryMethod = method === "GET" || method === "DELETE";

    return async (req: Request, ctx: CTX) => {
        try {
            const that = await makeAuthedCTX(ctx);

            const argsInOrder = Array.from({
                length: Object.keys(argsMeta).length,
            });

            if (isQueryMethod) {
                const rawArgs = parseQuery(req);
                for (const argName in argsMeta) {
                    const meta = argsMeta[argName];
                    argsInOrder[meta.index as number] =
                        meta.coerce === "deepObject"
                            ? readDeepObject(
                                  rawArgs,
                                  argName,
                                  meta.fields ?? {},
                              )
                            : coerceQueryValue(
                                  rawArgs[argName],
                                  meta.coerce,
                                  argName,
                              );
                }
            } else {
                const rawArgs = await parseJsonBody(req);
                for (const argName in argsMeta) {
                    const meta = argsMeta[argName];
                    argsInOrder[meta.index as number] = rawArgs[argName];
                }
            }

            const result = await fn.bind(that)(...(argsInOrder as A));
            if (result instanceof Response) {
                return result;
            }
            if (result === undefined) {
                return new Response(null, { status: 204 });
            }
            return jsonResponse(result);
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
    const routeMap = new Map<string, RESTRouteHandler>();
    for (const route of routes) {
        const key = `${route.method.toUpperCase()} ${normalizePath(route.path)}`;
        routeMap.set(key, route.handler);
    }

    const match = (req: Request): RESTRouteHandler | undefined => {
        const pathname = normalizePath(new URL(req.url).pathname);
        const key = `${req.method.toUpperCase()} ${pathname}`;
        return routeMap.get(key);
    };

    const fetch = async (req: Request): Promise<Response | undefined> => {
        const handler = match(req);
        if (!handler) return undefined;

        const rawCtx = await ctxFactory(req);
        const ctx: CTX = {
            headers: req.headers,
            __cobalt: undefined as unknown as CTX["__cobalt"],
            ...(rawCtx ?? {}),
        };
        return handler(req, ctx);
    };

    return { fetch, match };
};
