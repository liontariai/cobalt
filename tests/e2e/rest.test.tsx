import { describe, test, expect } from "bun:test";
import fs from "fs";
import path from "path";
import tar from "tar-stream";
import { createRestHandler, makeRESTResolverFn } from "@cobalt27/runtime";
import { OpenAPIGenerator, Flavors } from "@samarium.sdk/make";
import { initializeAndCompile } from "../../packages/dev/src/commands/shared";
import { buildSdkTarball } from "../../packages/dev/src/sdk";
import { compileRestDir } from "./compile-test-dir";
import "./setup";

const VALID_JSON_SCHEMA_TYPES = new Set([
    "string",
    "number",
    "integer",
    "boolean",
    "array",
    "object",
    "null",
]);
const VALID_HTTP_METHODS = new Set([
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
    "trace",
]);

const assertValidOpenAPI31 = (doc: {
    openapi?: string;
    info?: { title?: string; version?: string };
    paths?: Record<string, Record<string, any>>;
    components?: { schemas?: Record<string, any> };
}) => {
    expect(doc.openapi).toMatch(/^3\.1\.\d+$/);
    expect(typeof doc.info?.title).toBe("string");
    expect(typeof doc.info?.version).toBe("string");
    expect(doc.paths && typeof doc.paths === "object").toBe(true);

    const schemas = doc.components?.schemas ?? {};
    const operationIds = new Set<string>();

    const walkSchema = (node: any, loc: string, seen = new Set<any>()) => {
        if (!node || typeof node !== "object" || seen.has(node)) return;
        seen.add(node);
        if (Array.isArray(node)) {
            node.forEach((item, idx) => walkSchema(item, `${loc}[${idx}]`, seen));
            return;
        }
        // OAS 3.1 forbids OAS 3.0 `nullable` keyword.
        expect(node.nullable, `OAS 3.0 nullable at ${loc}`).toBeUndefined();

        if (typeof node.$ref === "string") {
            expect(node.$ref.startsWith("#/components/schemas/"), `ref format at ${loc}`).toBe(true);
            const target = node.$ref.slice("#/components/schemas/".length);
            expect(schemas[target], `dangling $ref ${node.$ref} at ${loc}`).toBeDefined();
        }
        if (node.type !== undefined) {
            const types = Array.isArray(node.type) ? node.type : [node.type];
            expect(types.length, `empty type array at ${loc}`).toBeGreaterThan(0);
            for (const t of types) {
                expect(VALID_JSON_SCHEMA_TYPES.has(t), `invalid type ${String(t)} at ${loc}`).toBe(true);
            }
        }
        if (node.prefixItems !== undefined) {
            expect(node.type, `tuple type at ${loc}`).toBe("array");
            expect(Array.isArray(node.prefixItems), `prefixItems array at ${loc}`).toBe(true);
        }
        if (Array.isArray(node.required) && node.properties) {
            expect(new Set(node.required).size, `duplicate required at ${loc}`).toBe(
                node.required.length,
            );
            for (const reqKey of node.required) {
                expect(node.properties[reqKey], `required "${reqKey}" missing in properties at ${loc}`).toBeDefined();
            }
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
                for (const [propName, propSchema] of Object.entries(value)) {
                    walkSchema(propSchema, `${loc}.properties.${propName}`, seen);
                }
                continue;
            }
            if (typeof value === "object" && value !== null) {
                walkSchema(value, `${loc}.${key}`, seen);
            }
        }
    };

    for (const [schemaName, schema] of Object.entries(schemas)) {
        walkSchema(schema, `components.schemas.${schemaName}`);
    }

    for (const [pathKey, pathItem] of Object.entries(doc.paths ?? {})) {
        expect(pathKey.startsWith("/"), `path must start with /: ${pathKey}`).toBe(true);
        for (const [method, op] of Object.entries(pathItem)) {
            expect(VALID_HTTP_METHODS.has(method), `invalid method ${method} on ${pathKey}`).toBe(true);
            expect(typeof op.operationId, `missing operationId on ${method} ${pathKey}`).toBe("string");
            expect(operationIds.has(op.operationId), `duplicate operationId ${op.operationId}`).toBe(false);
            operationIds.add(op.operationId);

            expect(op.responses && Object.keys(op.responses).length, `responses on ${method} ${pathKey}`).toBeGreaterThan(0);

            for (const param of op.parameters ?? []) {
                expect(typeof param.name).toBe("string");
                expect(typeof param.in).toBe("string");
                const hasSchema = param.schema !== undefined;
                const hasContent = param.content !== undefined;
                expect(hasSchema !== hasContent, `param ${param.name} must have exactly one of schema or content`).toBe(true);
                if (hasSchema) walkSchema(param.schema, `${pathKey}.${method}.param.${param.name}.schema`);
                if (hasContent) {
                    for (const [ct, media] of Object.entries<any>(param.content)) {
                        walkSchema(media?.schema, `${pathKey}.${method}.param.${param.name}.content.${ct}`);
                    }
                }
            }

            if (op.requestBody?.content) {
                for (const [ct, media] of Object.entries<any>(op.requestBody.content)) {
                    walkSchema(media?.schema, `${pathKey}.${method}.requestBody.${ct}`);
                }
            }
            for (const [status, resp] of Object.entries<any>(op.responses ?? {})) {
                for (const [ct, media] of Object.entries<any>(resp?.content ?? {})) {
                    walkSchema(media?.schema, `${pathKey}.${method}.responses.${status}.${ct}`);
                }
            }
        }
    }
};

describe("REST", () => {
    test("GET maps query params and POST maps JSON body", async () => {
        const { configureSdk, openapi } = await compileRestDir("./tests/rest");
        const sdk = (await import("./tests/.sdks/tests.rest")).default;
        configureSdk(sdk);

        const users = await sdk.getUsers({ search: "ada", limit: 5 })(
            ({ search, limit, items }) => ({
                search,
                limit,
                items,
            }),
        );
        const created = await sdk.postUsers({
            data: { name: "Ada", email: "ada@example.com" },
        })(({ id, name, email }) => ({ id, name, email }));
        expect(users).toEqual({
            search: "ada",
            limit: 5,
            items: ["a", "b"],
        });
        expect(created).toEqual({
            id: "1",
            name: "Ada",
            email: "ada@example.com",
        });

        expect(openapi?.paths["/users"]?.get).toBeTruthy();
        expect(openapi?.paths["/users"]?.post).toBeTruthy();
        expect(openapi?.paths["/search"]?.get).toBeTruthy();
    });

    test("GET flat object args use deepObject query params", async () => {
        const { configureSdk, restApp } = await compileRestDir("./tests/rest");
        const sdk = (await import("./tests/.sdks/tests.rest")).default;
        configureSdk(sdk);

        const searched = await sdk.getSearch({
            filter: { name: "Ada", minAge: 30 },
        })(({ name, minAge }) => ({
            name,
            minAge,
        }));
        expect(searched).toEqual({
            name: "Ada",
            minAge: 30,
        });

        const direct = await (
            await restApp.fetch(
                new Request(
                    "http://localhost/search?filter%5Bname%5D=Ada&filter%5BminAge%5D=30",
                ),
            )
        )!.json();
        expect(direct).toEqual({
            name: "Ada",
            minAge: 30,
        });

        const nested = await (
            await restApp.fetch(
                new Request(
                    `http://localhost/nested?filter=${encodeURIComponent(
                        JSON.stringify({ name: "Ada", address: { city: "London" } }),
                    )}`,
                ),
            )
        )!.json();
        expect(nested).toEqual({
            name: "Ada",
            city: "London",
        });
    });

    test("Query + GET coexist and REST-only types stay out of GraphQL", async () => {
        const { configureSdk, schema, openapi } = await compileRestDir("./tests/rest");
        const sdk = (await import("./tests/.sdks/tests.rest")).default;
        configureSdk(sdk);

        expect(schema).toContain("type Query");
        expect(schema).toContain("both:");
        expect(schema).not.toContain("restOnlyField");
        expect(openapi?.paths["/both"]?.get).toBeTruthy();

        const both = await sdk.getBoth(({ restOnlyField, count }) => ({
            restOnlyField,
            count,
        }));
        expect(both).toEqual({
            restOnlyField: "hello",
            count: 3,
        });

        expect(await sdk.query.both).toBe("from-query");
    });

    test("writes an OpenAPI schema with expected paths", async () => {
        const { openApiFile, openapi } = await compileRestDir("./tests/rest");
        expect(fs.existsSync(openApiFile)).toBe(true);
        expect(openapi?.openapi).toBe("3.1.0");
        const usersGet = openapi?.paths["/users"]?.get as {
            operationId?: string;
            parameters?: unknown;
        };
        const usersPost = openapi?.paths["/users"]?.post as {
            operationId?: string;
            requestBody?: unknown;
        };
        expect(usersGet?.operationId).toBe("getUsers");
        expect(usersPost?.operationId).toBe("postUsers");
        expect(usersGet?.parameters).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: "search", in: "query" }),
                expect.objectContaining({ name: "limit", in: "query" }),
            ]),
        );
        expect(usersPost?.requestBody).toBeTruthy();
    });

    test("OpenAPI expresses enums, tuples, custom scalars, and JSON query content", async () => {
        const { restApp, openapi } = await compileRestDir("./tests/rest");

        const status = await (
            await restApp.fetch(new Request("http://localhost/status?status=GREEN"))
        )!.json();
        expect(status).toBe("GREEN");
        const pair = await (
            await restApp.fetch(
                new Request(
                    `http://localhost/pair?pair=${encodeURIComponent(JSON.stringify(["Ada", 42]))}`,
                ),
            )
        )!.json();
        expect(pair).toEqual(["Ada", 42]);
        const when = await (
            await restApp.fetch(new Request("http://localhost/when"))
        )!.json();
        expect(when).toBe("2020-01-01T00:00:00.000Z");

        let kind = await (
            await restApp.fetch(new Request("http://localhost/kind?kind=ok"))
        )!.json();
        expect(kind).toBe("ok");
        kind = await (
            await restApp.fetch(new Request("http://localhost/kind?kind=1"))
        )!.json();
        expect(kind).toBe("1");

        type OpenApiDoc = {
            paths: Record<string, Record<string, any>>;
            components: { schemas: Record<string, any> };
        };
        const doc = openapi as OpenApiDoc;
        const schemas = doc.components.schemas;

        const resolve = (schema: any): any => {
            if (!schema) return schema;
            if (schema.$ref) {
                const name = String(schema.$ref).split("/").pop()!;
                return resolve(schemas[name]);
            }
            if (schema.anyOf) {
                return { ...schema, anyOf: schema.anyOf.map(resolve) };
            }
            return schema;
        };

        const unwrapNullable = (schema: any): any => {
            const resolved = resolve(schema);
            if (!resolved?.anyOf) return resolved;
            const nonNull = resolved.anyOf.filter((s: any) => s?.type !== "null");
            return nonNull.length === 1 ? nonNull[0] : resolved;
        };

        const hasAdditionalPropertiesTrue = (schema: any, seen = new Set<any>()): boolean => {
            if (!schema || typeof schema !== "object" || seen.has(schema)) return false;
            seen.add(schema);
            if (schema.additionalProperties === true) return true;
            return Object.values(schema).some(
                (value) => typeof value === "object" && hasAdditionalPropertiesTrue(value, seen),
            );
        };

        const statusGet = doc.paths["/status"]?.get;
        const statusParam = statusGet?.parameters?.find((p: any) => p.name === "status");
        const statusSchema = resolve(statusParam?.schema);
        expect(statusParam?.schema).toBeTruthy();
        expect(statusParam?.content).toBeUndefined();
        expect(statusSchema?.enum).toEqual(expect.arrayContaining(["RED", "GREEN", "BLUE"]));
        expect(hasAdditionalPropertiesTrue(statusSchema)).toBe(false);

        const pairGet = doc.paths["/pair"]?.get;
        const pairParam = pairGet?.parameters?.find((p: any) => p.name === "pair");
        const pairArgSchema = unwrapNullable(pairParam?.content?.["application/json"]?.schema);
        const pairReturnSchema = unwrapNullable(
            pairGet?.responses?.["200"]?.content?.["application/json"]?.schema,
        );
        expect(pairParam?.content?.["application/json"]?.schema).toBeTruthy();
        expect(pairParam?.schema).toBeUndefined();
        expect(pairArgSchema?.prefixItems).toBeTruthy();
        expect(pairReturnSchema?.prefixItems?.length).toBe(2);
        expect(pairReturnSchema?.items).toBe(false);
        expect(pairReturnSchema?.prefixItems?.[0]).toEqual(
            expect.objectContaining({ title: "name" }),
        );
        expect(pairReturnSchema?.prefixItems?.[1]).toEqual(
            expect.objectContaining({ title: "age" }),
        );
        expect(hasAdditionalPropertiesTrue(pairReturnSchema)).toBe(false);

        const whenSchema = resolve(
            doc.paths["/when"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema,
        );
        expect(whenSchema?.format).toBe("date-time");
        expect(whenSchema?.["x-typescript-type"]).toBe("Date");
        expect(whenSchema?.description).toBeUndefined();
        expect(hasAdditionalPropertiesTrue(whenSchema)).toBe(false);

        const kindParam = doc.paths["/kind"]?.get?.parameters?.find((p: any) => p.name === "kind");
        const kindSchema = unwrapNullable(kindParam?.schema);
        expect(kindParam?.schema).toBeTruthy();
        expect(kindParam?.content).toBeUndefined();
        expect(kindSchema?.enum).toEqual(expect.arrayContaining(["ok", "1"]));
        expect(kindSchema?.["x-typescript-type"]).toContain('"ok"');
        expect(kindSchema?.["x-typescript-type"]).toContain('"1"');
        expect(kindSchema?.description).toBeUndefined();
        expect(hasAdditionalPropertiesTrue(kindSchema)).toBe(false);

        const searchParam = doc.paths["/search"]?.get?.parameters?.find(
            (p: any) => p.name === "filter",
        );
        expect(searchParam?.style).toBe("deepObject");
        expect(searchParam?.explode).toBe(true);
        expect(searchParam?.schema).toBeTruthy();
        expect(searchParam?.content).toBeUndefined();

        const nestedParam = doc.paths["/nested"]?.get?.parameters?.find(
            (p: any) => p.name === "filter",
        );
        expect(nestedParam?.content?.["application/json"]?.schema).toBeTruthy();
        expect(nestedParam?.schema).toBeUndefined();
        expect(nestedParam?.style).toBeUndefined();

        const usersGet = doc.paths["/users"]?.get;
        const searchArg = usersGet?.parameters?.find((p: any) => p.name === "search");
        const limitArg = usersGet?.parameters?.find((p: any) => p.name === "limit");
        expect(searchArg?.required).toBe(false);
        expect(searchArg?.schema).toEqual({ type: "string" });
        expect(searchArg?.content).toBeUndefined();
        expect(limitArg?.required).toBe(false);
        expect(limitArg?.schema).toEqual({ type: "number", format: "double" });
        expect(limitArg?.content).toBeUndefined();

        const usersResponse = resolve(
            usersGet?.responses?.["200"]?.content?.["application/json"]?.schema,
        );
        expect(usersResponse?.required).toEqual(
            expect.arrayContaining(["search", "limit", "items"]),
        );
        expect(usersResponse?.properties?.search?.type).toEqual(["string", "null"]);
        expect(usersResponse?.properties?.limit?.type).toBe("number");

        const currentSdk = await new OpenAPIGenerator.Generator(
            Flavors.OpenAPI.default,
        ).generate({
            schema: openapi as never,
            options: {},
        });
        expect(currentSdk).toContain("search?: string");
        expect(currentSdk).toContain("limit?: number");
        expect(currentSdk).toContain("name?: string");
        expect(currentSdk).toContain("minAge?: number");
        expect(currentSdk).toContain("count: number");
        expect(currentSdk).toContain("search: string | null");
        expect(currentSdk).toMatch(/\[name:\s*string,\s*age:\s*number\]/);
        expect(currentSdk).not.toMatch(/\[name:\s*string,\s*age:\s*number,\s*\.\.\./);
        expect(currentSdk).not.toMatch(/search\?: any/);
        expect(currentSdk).not.toMatch(/limit\?: any/);
        expect(currentSdk).not.toMatch(/name\?:\s*any/);

        assertValidOpenAPI31(doc);
    });

    test("generated REST router uses runtime Hono wrapper and skips ctxFactory on unmatched routes", async () => {
        const { entrypoint, resolversPath } = await compileRestDir("./tests/rest");

        expect(entrypoint).not.toContain("hono");
        expect(entrypoint).not.toContain("X-Cobalt-Rest");
        expect(entrypoint).toContain("createRestHandler");

        if (require.cache[resolversPath]) {
            delete require.cache[resolversPath];
        }
        const resolvers = require(resolversPath) as {
            createRestApp: (
                ctxFactory: (req: Request) => Promise<any>,
            ) => {
                fetch: (req: Request) => Promise<Response | undefined>;
                app: {
                    use: (
                        path: string,
                        mw: (c: any, next: () => Promise<void>) => Promise<void>,
                    ) => unknown;
                };
            };
        };

        let ctxCalls = 0;
        const app = resolvers.createRestApp(async (req) => {
            ctxCalls++;
            return { headers: req.headers };
        });

        expect(app.app).toBeDefined();
        expect(await app.fetch(new Request("http://localhost/auth/callback"))).toBeUndefined();
        expect(await app.fetch(new Request("http://localhost/unknown"))).toBeUndefined();
        expect(
            await app.fetch(new Request("http://localhost/users", { method: "DELETE" })),
        ).toBeUndefined();
        expect(ctxCalls).toBe(0);

        const matched = await app.fetch(new Request("http://localhost/status/?status=BLUE"));
        expect(matched).toBeDefined();
        expect(matched!.status).toBe(200);
        expect(await matched!.json()).toBe("BLUE");
        expect(ctxCalls).toBe(1);
    });

    test("ignores helper exports matching verb prefixes and coerces numeric enums in GET", async () => {
        const { restApp, openapi, entrypoint } = await compileRestDir("./tests/rest");

        expect(entrypoint).not.toContain("GET_HELPER");
        expect(entrypoint).not.toContain("POST_PROCESS");
        expect(openapi?.paths["/priority"]?.get).toBeTruthy();
        expect(openapi?.paths["/priority"]?.post).toBeUndefined();

        const priorityParam = (openapi?.paths["/priority"]?.get as any)?.parameters?.find(
            (p: any) => p.name === "priority",
        );
        expect(priorityParam?.schema).toBeTruthy();
        expect(priorityParam?.content).toBeUndefined();

        const resp = await restApp.fetch(new Request("http://localhost/priority?priority=2"));
        expect(resp?.status).toBe(200);
        expect(await resp!.json()).toEqual({ priority: 2, isNumber: true });
    });

    test("POST preserves JSON null and does not double-parse JSON string fields", async () => {
        const { restApp } = await compileRestDir("./tests/rest");

        const resp = await restApp.fetch(
            new Request("http://localhost/echo", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    value: null,
                    payload: '{"count":1}',
                }),
            }),
        );
        expect(resp?.status).toBe(200);
        expect(await resp!.json()).toEqual({
            value: null,
            valueIsNull: true,
            payload: '{"count":1}',
            payloadType: "string",
        });
    });

    test("returns proper HTTP status codes for 400, 401, 204, Response passthrough, and 500", async () => {
        const { restApp } = await compileRestDir("./tests/rest");

        // 400 on malformed JSON body
        const badBody = await restApp.fetch(
            new Request("http://localhost/echo", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{not-json",
            }),
        );
        expect(badBody?.status).toBe(400);

        // 400 on invalid numeric query param
        const badNum = await restApp.fetch(
            new Request("http://localhost/users?limit=notanumber"),
        );
        expect(badNum?.status).toBe(400);

        // 400 on invalid JSON query param
        const badJsonQuery = await restApp.fetch(
            new Request("http://localhost/pair?pair=%7Bbad"),
        );
        expect(badJsonQuery?.status).toBe(400);

        // Direct runtime checks for 204, Response passthrough, 500, and 401
        const runtimeApp = createRestHandler(
            [
                {
                    method: "POST",
                    path: "/void",
                    handler: makeRESTResolverFn(() => undefined, {}, "POST"),
                },
                {
                    method: "GET",
                    path: "/custom",
                    handler: makeRESTResolverFn(
                        () =>
                            new Response("created", {
                                status: 201,
                                headers: { "X-Custom": "yes" },
                            }),
                        {},
                        "GET",
                    ),
                },
                {
                    method: "GET",
                    path: "/boom",
                    handler: makeRESTResolverFn(() => {
                        throw new Error("unexpected failure");
                    }),
                },
                {
                    method: "GET",
                    path: "/authed",
                    handler: makeRESTResolverFn(() => ({ ok: true })),
                },
            ],
            async (req) => ({
                headers: req.headers,
                __cobalt: {
                    auth: {
                        cobalt: {
                            oauth: {
                                verify: async (token: string) =>
                                    token === "valid-token"
                                        ? { subject: { id: "u1" } }
                                        : { err: new Error("Invalid token") },
                            },
                            sdk: { query: {}, mutation: {} },
                        },
                    },
                } as any,
            }),
        );

        const voidResp = await runtimeApp.fetch(
            new Request("http://localhost/void", {
                method: "POST",
                headers: { Authorization: "Bearer valid-token" },
            }),
        );
        expect(voidResp?.status).toBe(204);
        expect(await voidResp!.text()).toBe("");

        const customResp = await runtimeApp.fetch(
            new Request("http://localhost/custom", {
                headers: { Authorization: "Bearer valid-token" },
            }),
        );
        expect(customResp?.status).toBe(201);
        expect(customResp?.headers.get("x-custom")).toBe("yes");
        expect(await customResp!.text()).toBe("created");

        const boomResp = await runtimeApp.fetch(
            new Request("http://localhost/boom", {
                headers: { Authorization: "Bearer valid-token" },
            }),
        );
        expect(boomResp?.status).toBe(500);
        expect(await boomResp!.json()).toEqual({ message: "unexpected failure" });

        // 401 on malformed Bearer header
        const malformedBearer = await runtimeApp.fetch(
            new Request("http://localhost/authed", {
                headers: { Authorization: "Bearer" },
            }),
        );
        expect(malformedBearer?.status).toBe(401);

        // 401 on invalid token
        const badToken = await runtimeApp.fetch(
            new Request("http://localhost/authed", {
                headers: { Authorization: "Bearer wrong-token" },
            }),
        );
        expect(badToken?.status).toBe(401);
    });

    test("supports Samarium 0.32 dot-notation shortcuts on combined SDK entry", async () => {
        const { configureSdk } = await compileRestDir("./tests/rest");
        const sdk = (await import("./tests/.sdks/tests.rest")).default;
        configureSdk(sdk);

        const users = await sdk.getUsers({ search: "ada", limit: 5 })(
            ({ search, limit, items }) => ({ search, limit, items }),
        );
        expect(users).toEqual({
            search: "ada",
            limit: 5,
            items: ["a", "b"],
        });

        const created = await sdk.postUsers({
            data: { name: "Ada", email: "ada@example.com" },
        })(({ id, name, email }) => ({ id, name, email }));
        expect(created).toEqual({
            id: "1",
            name: "Ada",
            email: "ada@example.com",
        });

        const both = await sdk.getBoth(({ restOnlyField, count }) => ({
            restOnlyField,
            count,
        }));
        expect(both).toEqual({
            restOnlyField: "hello",
            count: 3,
        });

        expect(await sdk.getStatus({ status: "GREEN" })).toBe("GREEN");
        const when = await sdk.getWhen;
        expect(when).toBeInstanceOf(Date);
        expect(when.toISOString()).toBe("2020-01-01T00:00:00.000Z");

        // GraphQL query + REST batch callback both work through the same import
        expect(await sdk.query.both).toBe("from-query");
        const batched = await sdk.rest((op) => ({
            status: op.getStatus({ status: "BLUE" }),
        }));
        expect(batched.status).toBe("BLUE");
    });

    test("writes REST-only and GraphQL-only SDKs directly at sdkOut", async () => {
        const tmpBase = `/tmp/cobalt-sdk-modes-${Date.now()}`;
        const restOnlyDir = path.join(tmpBase, "rest-only");
        const gqlOnlyDir = path.join(tmpBase, "gql-only");
        fs.mkdirSync(path.join(restOnlyDir, "operations"), { recursive: true });
        fs.mkdirSync(path.join(gqlOnlyDir, "operations"), { recursive: true });

        try {
            const tsconfig = JSON.stringify({
                compilerOptions: {
                    strict: true,
                    target: "ESNext",
                    module: "ESNext",
                    moduleResolution: "bundler",
                },
            });
            fs.writeFileSync(path.join(restOnlyDir, "tsconfig.json"), tsconfig);
            fs.writeFileSync(path.join(gqlOnlyDir, "tsconfig.json"), tsconfig);
            fs.writeFileSync(
                path.join(restOnlyDir, "ctx.ts"),
                `export default async () => ({});\n`,
            );
            fs.writeFileSync(
                path.join(restOnlyDir, "operations/ping.ts"),
                `export function GET(name?: string) { return { pong: name ?? "ok" }; }\n`,
            );
            fs.writeFileSync(
                path.join(gqlOnlyDir, "ctx.ts"),
                `export default async () => ({});\n`,
            );
            fs.writeFileSync(
                path.join(gqlOnlyDir, "operations/hello.ts"),
                `export function Query() { return "hi"; }\n`,
            );

            const restSdkOut = path.join(restOnlyDir, "sdk.ts");
            const restCompiled = await initializeAndCompile(
                {
                    dir: path.join(restOnlyDir, "operations"),
                    port: 4000,
                    pretty: false,
                    sdkOut: restSdkOut,
                },
                undefined,
                true,
                {
                    writeResolversOut: async (_p, entrypoint) => {
                        const out = path.join(restOnlyDir, "resolvers.ts");
                        await Bun.write(
                            out,
                            entrypoint.replace(
                                '"@cobalt27/runtime"',
                                `"${Bun.resolveSync("@cobalt27/runtime", process.cwd())}"`,
                            ),
                        );
                        return out;
                    },
                },
            );
            await Promise.all([
                restCompiled.writeSdkOut(),
                restCompiled.writeRestSdkOut(),
            ]);

            expect(fs.existsSync(restSdkOut)).toBe(true);
            expect(fs.existsSync(path.join(restOnlyDir, "sdk.graphql.ts"))).toBe(false);
            expect(fs.existsSync(path.join(restOnlyDir, "sdk.rest.ts"))).toBe(false);
            const restOnlySdk = (await import(restSdkOut)).default;
            const restOnlyApp = require(restCompiled.resolversPath).createRestApp(
                async (req: Request) => ({ headers: req.headers }),
            );
            restOnlySdk.init({
                fetcher: async (input: string | URL | Request, init?: RequestInit) => {
                    const url =
                        typeof input === "string"
                            ? input
                            : input instanceof URL
                              ? input.href
                              : input.url;
                    return (await restOnlyApp.fetch(new Request(url, init)))!;
                },
            });
            const pong = await restOnlySdk.getPing({ name: "cobalt" })(
                ({ pong }: { pong: string }) => ({ pong }),
            );
            expect(pong).toEqual({ pong: "cobalt" });

            const gqlSdkOut = path.join(gqlOnlyDir, "sdk.ts");
            const gqlCompiled = await initializeAndCompile(
                {
                    dir: path.join(gqlOnlyDir, "operations"),
                    port: 4000,
                    pretty: false,
                    sdkOut: gqlSdkOut,
                },
                undefined,
                true,
                {
                    writeResolversOut: async (_p, entrypoint) => {
                        const out = path.join(gqlOnlyDir, "resolvers.ts");
                        await Bun.write(
                            out,
                            entrypoint.replace(
                                '"@cobalt27/runtime"',
                                `"${Bun.resolveSync("@cobalt27/runtime", process.cwd())}"`,
                            ),
                        );
                        return out;
                    },
                },
            );
            await Promise.all([
                gqlCompiled.writeSdkOut(),
                gqlCompiled.writeRestSdkOut(),
            ]);

            expect(fs.existsSync(gqlSdkOut)).toBe(true);
            expect(fs.existsSync(path.join(gqlOnlyDir, "sdk.graphql.ts"))).toBe(false);
            expect(fs.existsSync(path.join(gqlOnlyDir, "sdk.rest.ts"))).toBe(false);
            expect(fs.readFileSync(gqlSdkOut, "utf8")).not.toContain("./sdk.graphql");
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });

    test("/cobalt/sdk tarball bundles combined GraphQL+REST and REST-only SDKs", async () => {
        const unpackTarGz = async (resp: Response, destDir: string) => {
            const gz = new Uint8Array(await resp.arrayBuffer());
            const tarBytes = Bun.gunzipSync(gz);
            const extract = tar.extract();
            const entries: string[] = [];

            await new Promise<void>((resolve, reject) => {
                extract.on("entry", (header, stream, next) => {
                    entries.push(header.name);
                    const chunks: Buffer[] = [];
                    stream.on("data", (c: unknown) =>
                        chunks.push(Buffer.from(c as Uint8Array)),
                    );
                    stream.on("end", () => {
                        const outPath = path.join(destDir, header.name);
                        fs.mkdirSync(path.dirname(outPath), { recursive: true });
                        fs.writeFileSync(outPath, Buffer.concat(chunks));
                        next();
                    });
                    stream.on("error", reject);
                });
                extract.on("finish", resolve);
                extract.on("error", reject);
                extract.end(Buffer.from(tarBytes));
            });

            return entries;
        };

        const { gqlSchema, openapi, configureSdk } = await compileRestDir("./tests/rest");
        const tmpBase = `/tmp/cobalt-sdk-tarball-${Date.now()}`;
        const hybridDir = path.join(tmpBase, "hybrid");
        const restOnlyDir = path.join(tmpBase, "rest-only");

        try {
            // Hybrid tarball (GraphQL + REST)
            const hybridResp = await buildSdkTarball({
                gqlSchema,
                openapi,
                origin: "http://localhost:4000",
            });
            expect(hybridResp.status).toBe(200);
            expect(hybridResp.headers.get("content-type")).toBe("application/gzip");

            const hybridEntries = await unpackTarGz(hybridResp, hybridDir);
            expect(hybridEntries).toEqual(
                expect.arrayContaining([
                    "package/package.json",
                    "package/index.js",
                    "package/index.d.ts",
                    "package/sdk.graphql.js",
                    "package/sdk.graphql.d.ts",
                    "package/sdk.rest.js",
                    "package/sdk.rest.d.ts",
                    "package/tsconfig.json",
                ]),
            );

            const hybridSdk = (
                await import(path.join(hybridDir, "package/index.js"))
            ).default;
            await configureSdk(hybridSdk);

            expect(await hybridSdk.query.both).toBe("from-query");
            const users = await hybridSdk.getUsers({ search: "ada", limit: 3 })(
                ({ search, limit, items }: any) => ({ search, limit, items }),
            );
            expect(users).toEqual({
                search: "ada",
                limit: 3,
                items: ["a", "b"],
            });
            expect(await hybridSdk.getStatus({ status: "RED" })).toBe("RED");

            // REST-only tarball (no GraphQL)
            const restResp = await buildSdkTarball({
                openapi,
                origin: "http://localhost:4000",
            });
            expect(restResp.status).toBe(200);

            const restEntries = await unpackTarGz(restResp, restOnlyDir);
            expect(restEntries).toEqual(
                expect.arrayContaining([
                    "package/package.json",
                    "package/index.js",
                    "package/index.d.ts",
                    "package/tsconfig.json",
                ]),
            );
            expect(restEntries).not.toContain("package/sdk.graphql.js");
            expect(restEntries).not.toContain("package/sdk.rest.js");

            const restOnlySdk = (
                await import(path.join(restOnlyDir, "package/index.js"))
            ).default;
            await configureSdk(restOnlySdk);
            expect(await restOnlySdk.getStatus({ status: "GREEN" })).toBe("GREEN");
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });

    test("collects File, Blob, Uint8Array, ArrayBuffer, Response, and void without leaking into GraphQL or components.schemas", async () => {
        const { schema, openapi } = await compileRestDir("./tests/rest");

        for (const forbidden of [
            "File",
            "Blob",
            "Uint8Array",
            "ArrayBuffer",
            "Response",
        ]) {
            expect(schema).not.toContain(`scalar ${forbidden}`);
            expect(schema).not.toContain(`type ${forbidden}`);
            expect(schema).not.toContain(`input ${forbidden}`);
            expect(openapi?.components?.schemas?.[forbidden]).toBeUndefined();
        }

        const doc = openapi as {
            openapi: string;
            info: { title: string; version: string };
            paths: Record<string, Record<string, any>>;
            components: { schemas: Record<string, any> };
        };

        // Multipart upload (inferred from todoId + file + note?)
        const attachmentPost = doc.paths["/attachment"]?.post;
        expect(attachmentPost?.operationId).toBe("postAttachment");
        expect(
            attachmentPost?.requestBody?.content?.["multipart/form-data"]?.schema,
        ).toEqual({
            type: "object",
            properties: {
                todoId: { type: "string" },
                file: { type: "string", format: "binary" },
                note: { type: "string" },
            },
            required: ["todoId", "file"],
        });
        expect(
            attachmentPost?.requestBody?.content?.["application/json"],
        ).toBeUndefined();

        // Blob download
        const attachmentGet = doc.paths["/attachment"]?.get;
        expect(
            attachmentGet?.responses?.["200"]?.content?.[
                "application/octet-stream"
            ]?.schema,
        ).toEqual({ type: "string", format: "binary" });
        expect(
            attachmentGet?.responses?.["200"]?.content?.["application/json"],
        ).toBeUndefined();

        // Single raw binary upload (Uint8Array POST, ArrayBuffer PUT)
        const importPost = doc.paths["/importRaw"]?.post;
        expect(importPost?.requestBody?.required).toBe(true);
        expect(
            importPost?.requestBody?.content?.["application/octet-stream"]
                ?.schema,
        ).toEqual({ type: "string", format: "binary" });
        const importPut = doc.paths["/importRaw"]?.put;
        expect(
            importPut?.requestBody?.content?.["application/octet-stream"]
                ?.schema,
        ).toEqual({ type: "string", format: "binary" });

        // Inferred text/csv download (ignoring 400 text/plain branch) + $body text/plain upload/response
        const csvGet = doc.paths["/exportCsv"]?.get;
        expect(
            csvGet?.responses?.["200"]?.content?.["text/csv"]?.schema,
        ).toEqual({ type: "string" });
        const csvPost = doc.paths["/exportCsv"]?.post;
        expect(
            csvPost?.requestBody?.content?.["text/plain"]?.schema,
        ).toEqual({ type: "string" });
        expect(
            csvPost?.responses?.["200"]?.content?.["text/plain"]?.schema,
        ).toEqual({ type: "string" });

        // Response passthrough: literal Content-Type inferred, dynamic Content-Type falls back to octet-stream
        const respGet = doc.paths["/downloadResponse"]?.get;
        expect(
            respGet?.responses?.["200"]?.content?.["text/csv"]?.schema,
        ).toEqual({ type: "string" });
        const respPost = doc.paths["/downloadResponse"]?.post;
        expect(
            respPost?.requestBody?.content?.["application/json"]?.schema,
        ).toBeTruthy();
        expect(
            respPost?.responses?.["200"]?.content?.["application/octet-stream"]
                ?.schema,
        ).toEqual({ type: "string", format: "binary" });

        // Uint8Array download + void 204
        const bytesGet = doc.paths["/downloadBytes"]?.get;
        expect(
            bytesGet?.responses?.["200"]?.content?.["application/octet-stream"]
                ?.schema,
        ).toEqual({ type: "string", format: "binary" });
        const bytesDelete = doc.paths["/downloadBytes"]?.delete;
        expect(bytesDelete?.responses?.["204"]).toEqual({
            description: "No Content",
        });
        expect(bytesDelete?.responses?.["200"]).toBeUndefined();

        assertValidOpenAPI31(doc);
    });

    test("handles multipart, octet-stream, text request bodies, mismatched Content-Type, and raw text/binary responses", async () => {
        const { restApp, configureSdk } = await compileRestDir("./tests/rest");

        // 1. Multipart file upload with named fields
        const form = new FormData();
        form.append("todoId", "todo-42");
        form.append(
            "file",
            new File(["hello multipart"], "notes.txt", { type: "text/plain" }),
        );
        form.append("note", "from test");
        const multipartResp = await restApp.fetch(
            new Request("http://localhost/attachment", {
                method: "POST",
                body: form,
            }),
        );
        expect(multipartResp?.status).toBe(200);
        expect(multipartResp?.headers.get("content-type")).toBe(
            "application/json",
        );
        expect(await multipartResp!.json()).toEqual({
            todoId: "todo-42",
            filename: "notes.txt",
            size: 15,
            type: expect.stringContaining("text/plain"),
            text: "hello multipart",
            note: "from test",
        });

        // Multipart mismatch (JSON sent to multipart endpoint -> 400)
        const badMultipartCt = await restApp.fetch(
            new Request("http://localhost/attachment", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ todoId: "1", file: "not-a-file" }),
            }),
        );
        expect(badMultipartCt?.status).toBe(400);

        // Multipart non-file string sent in file slot -> 400
        const badFilePart = new FormData();
        badFilePart.append("todoId", "1");
        badFilePart.append("file", "just-a-string");
        const badFilePartResp = await restApp.fetch(
            new Request("http://localhost/attachment", {
                method: "POST",
                body: badFilePart,
            }),
        );
        expect(badFilePartResp?.status).toBe(400);

        // 2. Raw binary upload (Uint8Array POST & ArrayBuffer PUT)
        const rawBytes = new Uint8Array([0x2a, 0x01, 0x02, 0x03]);
        const binPostResp = await restApp.fetch(
            new Request("http://localhost/importRaw", {
                method: "POST",
                headers: { "Content-Type": "application/octet-stream" },
                body: rawBytes,
            }),
        );
        expect(binPostResp?.status).toBe(200);
        expect(await binPostResp!.json()).toEqual({
            byteLength: 4,
            firstByte: 0x2a,
        });

        const binPutResp = await restApp.fetch(
            new Request("http://localhost/importRaw", {
                method: "PUT",
                headers: { "Content-Type": "application/octet-stream" },
                body: rawBytes.buffer,
            }),
        );
        expect(binPutResp?.status).toBe(200);
        expect(await binPutResp!.json()).toEqual({ byteLength: 4 });

        // Mismatched Content-Type on raw binary endpoint -> 400
        const badBinCt = await restApp.fetch(
            new Request("http://localhost/importRaw", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ a: 1 }),
            }),
        );
        expect(badBinCt?.status).toBe(400);

        // Mismatched Content-Type on JSON endpoint -> 400
        const badJsonCt = await restApp.fetch(
            new Request("http://localhost/echo", {
                method: "POST",
                headers: { "Content-Type": "text/plain" },
                body: "hello",
            }),
        );
        expect(badJsonCt?.status).toBe(400);

        // 3. Text request & text/csv / text/plain responses without JSON wrapping
        const csvGetResp = await restApp.fetch(
            new Request("http://localhost/exportCsv?header=id,name"),
        );
        expect(csvGetResp?.status).toBe(200);
        expect(csvGetResp?.headers.get("content-type")).toBe(
            "text/csv; charset=utf-8",
        );
        expect(await csvGetResp!.text()).toBe("id,name\n1,Buy milk\n");

        const textPostResp = await restApp.fetch(
            new Request("http://localhost/exportCsv", {
                method: "POST",
                headers: { "Content-Type": "text/plain; charset=utf-8" },
                body: "alpha\nbeta\ngamma\n",
            }),
        );
        expect(textPostResp?.status).toBe(200);
        expect(textPostResp?.headers.get("content-type")).toBe(
            "text/plain; charset=utf-8",
        );
        expect(await textPostResp!.text()).toBe("lines:3");

        // $body: string accepts any text/* media type (e.g. text/csv)
        const csvPostResp = await restApp.fetch(
            new Request("http://localhost/exportCsv", {
                method: "POST",
                headers: { "Content-Type": "text/csv; charset=utf-8" },
                body: "id,text\n1,Buy milk\n",
            }),
        );
        expect(csvPostResp?.status).toBe(200);
        expect(await csvPostResp!.text()).toBe("lines:2");

        // Dynamic Content-Type on Response passthrough preserves runtime header
        const dynamicResp = await restApp.fetch(
            new Request("http://localhost/downloadResponse", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ mime: "application/pdf" }),
            }),
        );
        expect(dynamicResp?.status).toBe(200);
        expect(dynamicResp?.headers.get("content-type")).toBe(
            "application/pdf",
        );
        expect(await dynamicResp!.text()).toBe("raw-bytes");

        // Mismatched Content-Type on text endpoint -> 400
        const badTextCt = await restApp.fetch(
            new Request("http://localhost/exportCsv", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ body: "x" }),
            }),
        );
        expect(badTextCt?.status).toBe(400);

        // 4. Binary downloads (Blob & Uint8Array) without JSON wrapping
        const blobResp = await restApp.fetch(
            new Request("http://localhost/attachment?id=abc"),
        );
        expect(blobResp?.status).toBe(200);
        expect(blobResp?.headers.get("content-type")).toBe(
            "application/octet-stream",
        );
        expect(await blobResp!.text()).toBe("binary:abc");

        const bytesResp = await restApp.fetch(
            new Request("http://localhost/downloadBytes"),
        );
        expect(bytesResp?.status).toBe(200);
        expect(bytesResp?.headers.get("content-type")).toBe(
            "application/octet-stream",
        );
        expect(new Uint8Array(await bytesResp!.arrayBuffer())).toEqual(
            new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        );

        // 5. Response passthrough preserves Content-Disposition & headers
        const passthroughResp = await restApp.fetch(
            new Request("http://localhost/downloadResponse?filename=export.csv"),
        );
        expect(passthroughResp?.status).toBe(200);
        expect(passthroughResp?.headers.get("content-type")).toBe(
            "text/csv; charset=utf-8",
        );
        expect(passthroughResp?.headers.get("content-disposition")).toBe(
            'attachment; filename="export.csv"',
        );
        expect(await passthroughResp!.text()).toBe("id,title\n1,Ship REST\n");

        // 6. Void DELETE -> 204 No Content
        const voidDelResp = await restApp.fetch(
            new Request("http://localhost/downloadBytes", { method: "DELETE" }),
        );
        expect(voidDelResp?.status).toBe(204);
        expect(await voidDelResp!.text()).toBe("");

        // 7. Generated SDK round-trips (Samarium 0.33.0: multipart, $body binary/text,
        // text & binary downloads returning string/ArrayBuffer, and 204 void)
        const sdk = (await import("./tests/.sdks/tests.rest")).default;
        await configureSdk(sdk);

        // Multipart file upload with named fields
        const uploaded = await sdk.postAttachment({
            todoId: "todo-7",
            file: new File(["sdk multipart"], "doc.txt", {
                type: "text/plain",
            }),
            note: "via sdk",
        })(({ todoId, filename, size, type, text, note }) => ({
            todoId,
            filename,
            size,
            type,
            text,
            note,
        }));
        expect(uploaded).toEqual({
            todoId: "todo-7",
            filename: "doc.txt",
            size: 13,
            type: expect.stringContaining("text/plain"),
            text: "sdk multipart",
            note: "via sdk",
        });

        // Raw binary uploads via $body (Uint8Array + Blob)
        const importedBytes = await sdk.postImportRaw({
            $body: new Uint8Array([0x42, 0x01, 0x02]),
        })(({ byteLength, firstByte }) => ({ byteLength, firstByte }));
        expect(importedBytes).toEqual({ byteLength: 3, firstByte: 0x42 });

        const importedBlob = await sdk.putImportRaw({
            $body: new Blob([new Uint8Array([1, 2, 3, 4, 5])]),
        })(({ byteLength }) => ({ byteLength }));
        expect(importedBlob).toEqual({ byteLength: 5 });

        // Raw text upload via $body
        const lineCount = await sdk.postExportCsv({
            $body: "line1\nline2\n",
        });
        expect(lineCount).toBe("lines:2");

        // Text/CSV downloads (no field selection callback)
        expect(await sdk.getExportCsv({ header: "id,name" })).toBe(
            "id,name\n1,Buy milk\n",
        );
        expect(await sdk.getDownloadResponse({ filename: "sdk.csv" })).toBe(
            "id,title\n1,Ship REST\n",
        );

        // Binary downloads returning ArrayBuffer (no field selection callback)
        const downloadedBytes = await sdk.getDownloadBytes;
        expect(downloadedBytes).toBeInstanceOf(ArrayBuffer);
        expect(new Uint8Array(downloadedBytes)).toEqual(
            new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        );

        const downloadedAttachment = await sdk.getAttachment({ id: "att-9" });
        expect(downloadedAttachment).toBeInstanceOf(ArrayBuffer);
        expect(new TextDecoder().decode(downloadedAttachment)).toBe(
            "binary:att-9",
        );

        // 204 No Content void delete
        const deleted = await sdk.deleteDownloadBytes;
        expect(deleted).toBeUndefined();

        // Compile-time TypeScript check of generated REST SDK call shapes
        const { compileSdkFilesInMemory } = await import(
            "../../packages/dev/src/sdk"
        );
        const restSdkSource = fs.readFileSync(
            path.join(__dirname, "tests/.sdks/tests.rest.rest.ts"),
            "utf8",
        );
        const { diagnostics } = compileSdkFilesInMemory({
            "sdk.rest.ts": restSdkSource,
            "consumer.ts": `
                import sdk from "./sdk.rest";

                async function check(file: File, bytes: Uint8Array) {
                    const mp = await sdk.postAttachment({ todoId: "1", file, note: "ok" })(
                        ({ filename, size }) => ({ filename, size }),
                    );
                    const _mpName: string = mp.filename;
                    const _mpSize: number = mp.size;

                    const raw = await sdk.postImportRaw({ $body: bytes })(
                        ({ byteLength }) => ({ byteLength }),
                    );
                    const _rawLen: number = raw.byteLength;

                    const rawFile = await sdk.putImportRaw({ $body: file })(
                        ({ byteLength }) => ({ byteLength }),
                    );
                    const _rawFileLen: number = rawFile.byteLength;

                    const txt: string = await sdk.postExportCsv({ $body: "a\\nb" });
                    const csv: string = await sdk.getExportCsv({ header: "id,name" });
                    const bin: ArrayBuffer = await sdk.getDownloadBytes;
                    const att: ArrayBuffer = await sdk.getAttachment({ id: "1" });
                    const empty: void = await sdk.deleteDownloadBytes;
                    return [_mpName, _mpSize, _rawLen, _rawFileLen, txt, csv, bin, att, empty];
                }
                export { check };
            `,
        });
        const consumerDiagnostics = diagnostics.filter(
            (d) => d.file?.fileName === "consumer.ts",
        );
        expect(
            consumerDiagnostics.map((d) =>
                typeof d.messageText === "string"
                    ? d.messageText
                    : d.messageText.messageText,
            ),
        ).toEqual([]);
    });

    test("runtime auth runs before raw body parsing and ctxFactory receives unconsumed Request", async () => {
        let sawOriginalBodyUsed: boolean | undefined;
        let handlerInvoked = false;

        const runtimeApp = createRestHandler(
            [
                {
                    method: "POST",
                    path: "/raw-file",
                    handler: makeRESTResolverFn(
                        async (file: File) => {
                            handlerInvoked = true;
                            return {
                                name: file.name,
                                type: file.type,
                                text: await file.text(),
                            };
                        },
                        {},
                        "POST",
                        {
                            request: {
                                kind: "binary",
                                mediaType: "application/octet-stream",
                                binaryKind: "File",
                                index: 0,
                                required: true,
                            },
                        },
                    ),
                },
                {
                    method: "POST",
                    path: "/multipart-list",
                    handler: makeRESTResolverFn(
                        async (
                            count: number,
                            active: boolean,
                            files: File[],
                        ) => ({
                            count,
                            active,
                            names: files.map((f) => f.name),
                        }),
                        {
                            count: { index: 0, coerce: "number", required: true },
                            active: { index: 1, coerce: "boolean", required: true },
                            files: {
                                index: 2,
                                coerce: "file",
                                isList: true,
                                required: true,
                            },
                        },
                        "POST",
                        { request: { kind: "multipart" } },
                    ),
                },
                {
                    method: "GET",
                    path: "/typed-blob",
                    handler: makeRESTResolverFn(
                        () => new Blob(["%PDF-1.7"], { type: "application/pdf" }),
                        {},
                        "GET",
                        {
                            response: {
                                kind: "binary",
                                mediaType: "application/octet-stream",
                                explicitMediaType: false,
                            },
                        },
                    ),
                },
            ],
            async (req) => {
                sawOriginalBodyUsed = req.bodyUsed;
                return {
                    headers: req.headers,
                    __cobalt: {
                        auth: {
                            cobalt: {
                                oauth: {
                                    verify: async (token: string) =>
                                        token === "good"
                                            ? { subject: { id: "u1" } }
                                            : { err: new Error("Bad token") },
                                },
                                sdk: { query: {}, mutation: {} },
                            },
                        },
                    } as any,
                };
            },
        );

        // Auth rejects BEFORE parsing body (even with wrong Content-Type!)
        const unauthed = await runtimeApp.fetch(
            new Request("http://localhost/raw-file", {
                method: "POST",
                headers: {
                    Authorization: "Bearer bad",
                    "Content-Type": "text/plain",
                },
                body: "not binary",
            }),
        );
        expect(unauthed?.status).toBe(401);
        expect(handlerInvoked).toBe(false);
        expect(sawOriginalBodyUsed).toBe(false);

        // Valid auth + raw File with Content-Disposition filename
        const authed = await runtimeApp.fetch(
            new Request("http://localhost/raw-file", {
                method: "POST",
                headers: {
                    Authorization: "Bearer good",
                    "Content-Type": "application/octet-stream",
                    "Content-Disposition": 'attachment; filename="report.bin"',
                },
                body: new Uint8Array([104, 105]),
            }),
        );
        expect(authed?.status).toBe(200);
        expect(sawOriginalBodyUsed).toBe(false);
        expect(await authed!.json()).toEqual({
            name: "report.bin",
            type: "application/octet-stream",
            text: "hi",
        });

        // Multipart with coerced number, boolean, and File[] list
        const form = new FormData();
        form.append("count", "2");
        form.append("active", "true");
        form.append("files", new File(["a"], "a.txt"));
        form.append("files", new File(["b"], "b.txt"));
        const listResp = await runtimeApp.fetch(
            new Request("http://localhost/multipart-list", {
                method: "POST",
                headers: { Authorization: "Bearer good" },
                body: form,
            }),
        );
        expect(listResp?.status).toBe(200);
        expect(await listResp!.json()).toEqual({
            count: 2,
            active: true,
            names: ["a.txt", "b.txt"],
        });

        // Blob with its own MIME type preserves result.type
        const pdfResp = await runtimeApp.fetch(
            new Request("http://localhost/typed-blob", {
                headers: { Authorization: "Bearer good" },
            }),
        );
        expect(pdfResp?.status).toBe(200);
        expect(pdfResp?.headers.get("content-type")).toBe("application/pdf");
        expect(await pdfResp!.text()).toBe("%PDF-1.7");
    });

    test("rejects File/Blob/Response in GraphQL operations and binary GET query params", async () => {
        const tmpBase = `/tmp/cobalt-rest-guards-${Date.now()}`;
        const makeFixture = (name: string, opCode: string) => {
            const dir = path.join(tmpBase, name);
            fs.mkdirSync(path.join(dir, "operations"), { recursive: true });
            fs.writeFileSync(
                path.join(dir, "tsconfig.json"),
                JSON.stringify({
                    compilerOptions: {
                        strict: true,
                        target: "ESNext",
                        module: "ESNext",
                        moduleResolution: "bundler",
                    },
                }),
            );
            fs.writeFileSync(
                path.join(dir, "ctx.ts"),
                `export default async () => ({});\n`,
            );
            fs.writeFileSync(path.join(dir, "operations/op.ts"), opCode);
            return path.join(dir, "operations");
        };

        try {
            const { Generator } = await import("@cobalt27/generate");
            const gen = new Generator();

            // GraphQL arg using File -> error
            await expect(
                gen.generate(
                    makeFixture(
                        "gql-file-arg",
                        `export function Mutation(file: File) { return file.name; }\n`,
                    ),
                ),
            ).rejects.toThrow(/cannot use REST-only type "File"/);

            // GraphQL return using Response -> error
            await expect(
                gen.generate(
                    makeFixture(
                        "gql-response-ret",
                        `export function Query(): Response { return new Response("ok"); }\n`,
                    ),
                ),
            ).rejects.toThrow(/cannot return REST-only type "Response"/);

            // REST GET with File query param -> error
            await expect(
                gen.generate(
                    makeFixture(
                        "rest-get-file",
                        `export function GET(file: File) { return file.name; }\n`,
                    ),
                ),
            ).rejects.toThrow(/cannot use binary type "File" in query parameter/);

            // Single string param NOT named $body stays JSON object body
            const jsonSingleString = await gen.generate(
                makeFixture(
                    "rest-single-string-json",
                    `export function POST(name: string) { return { name }; }\n`,
                ),
            );
            expect(
                (jsonSingleString.openapi?.paths["/op"]?.post as any)
                    ?.requestBody?.content?.["application/json"]?.schema,
            ).toEqual({
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
            });

            // Unannotated async `new Response(...)` infers Response + Content-Type when tsconfig uses `lib: ["DOM", "ES2022"]` & `moduleResolution: "bundler"`
            const inferredDir = path.join(tmpBase, "rest-inferred-response");
            fs.mkdirSync(path.join(inferredDir, "operations"), {
                recursive: true,
            });
            fs.writeFileSync(
                path.join(inferredDir, "tsconfig.json"),
                JSON.stringify({
                    compilerOptions: {
                        lib: ["DOM", "DOM.Iterable", "ES2022"],
                        target: "ES2022",
                        module: "ES2022",
                        moduleResolution: "bundler",
                        jsx: "react-jsx",
                        strict: true,
                    },
                }),
            );
            fs.writeFileSync(
                path.join(inferredDir, "ctx.ts"),
                `export default async () => ({});\n`,
            );
            fs.writeFileSync(
                path.join(inferredDir, "operations/export.ts"),
                `export async function GET() {\n    return new Response("a,b\\n1,2\\n", {\n        headers: { "Content-Type": "text/csv; charset=utf-8" },\n    });\n}\n`,
            );
            const inferredRes = await gen.generate(
                path.join(inferredDir, "operations"),
            );
            expect(
                (inferredRes.openapi?.paths["/export"]?.get as any)?.responses?.[
                    "200"
                ]?.content?.["text/csv"]?.schema,
            ).toEqual({ type: "string" });
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });

    test("normalizes true, false, and boolean unions to Boolean without named true/false scalars", async () => {
        const tmpBase = `/tmp/cobalt-bool-literals-${Date.now()}`;
        const opsDir = path.join(tmpBase, "operations");
        fs.mkdirSync(opsDir, { recursive: true });

        try {
            fs.writeFileSync(
                path.join(tmpBase, "tsconfig.json"),
                JSON.stringify({
                    compilerOptions: {
                        lib: ["DOM", "ES2022"],
                        target: "ES2022",
                        module: "ES2022",
                        moduleResolution: "bundler",
                        strict: true,
                    },
                }),
            );
            fs.writeFileSync(
                path.join(tmpBase, "ctx.ts"),
                `export default async () => ({});\n`,
            );
            fs.writeFileSync(
                path.join(opsDir, "flags.ts"),
                `type BoolFilter = { equals?: boolean; not?: boolean };

export function Query(
    alwaysTrue: true,
    alwaysFalse: false,
    both: true | false,
    filter?: boolean | BoolFilter,
    defaultTrue = true,
    defaultFalse = false,
) {
    return {
        litTrue: true as const,
        litFalse: false as const,
        unionVal: both,
        gotTrue: alwaysTrue,
        gotFalse: alwaysFalse,
        defaultTrue,
        defaultFalse,
        hasFilter: filter !== undefined,
    };
}

export function GET(
    onlyTrue: true = true,
    onlyFalse: false = false,
    either: true | false = true,
) {
    return {
        onlyTrue,
        onlyFalse,
        either,
        constTrue: true as const,
        constFalse: false as const,
    };
}
`,
            );

            const sdkOut = path.join(tmpBase, "sdk.ts");
            const compiled = await initializeAndCompile(
                {
                    dir: opsDir,
                    port: 4000,
                    pretty: false,
                    sdkOut,
                },
                undefined,
                true,
                {
                    writeResolversOut: async (_p, entrypoint) => {
                        const out = path.join(tmpBase, "resolvers.ts");
                        await Bun.write(
                            out,
                            entrypoint.replace(
                                '"@cobalt27/runtime"',
                                `"${Bun.resolveSync("@cobalt27/runtime", process.cwd())}"`,
                            ),
                        );
                        return out;
                    },
                },
            );
            await Promise.all([
                compiled.writeSdkOut(),
                compiled.writeRestSdkOut(),
            ]);

            // GraphQL schema: Boolean everywhere, no named true/false scalars or @typedef references
            expect(compiled.gql).not.toMatch(/\bscalar\s+(true|false)\b/);
            expect(compiled.gql).not.toMatch(/:\s*(true|false)!?\b/);
            expect(compiled.gql).not.toMatch(/@typedef\s*\{[^}]*\b(true|false)\b/);
            expect(compiled.gql).toContain("alwaysTrue: Boolean!");
            expect(compiled.gql).toContain("alwaysFalse: Boolean!");
            expect(compiled.gql).toContain("both: Boolean!");
            expect(compiled.gql).toContain("litTrue: Boolean!");
            expect(compiled.gql).toContain("litFalse: Boolean!");
            expect(compiled.gql).toMatch(/@typedef\s*\{boolean\s*\|/);

            // OpenAPI schema: { type: "boolean" } everywhere, no named true/false component schemas
            const doc = compiled.openapi as any;
            expect(doc.components?.schemas?.true).toBeUndefined();
            expect(doc.components?.schemas?.false).toBeUndefined();
            const getParams = doc.paths["/flags"].get.parameters;
            for (const name of ["onlyTrue", "onlyFalse", "either"]) {
                const p = getParams.find((x: any) => x.name === name);
                expect(p?.schema).toEqual({ type: "boolean" });
            }
            assertValidOpenAPI31(doc);

            // Generated SDKs: no invalid `export type true` / `export type false`, and consumer typechecks cleanly
            expect(compiled.sdkContent).not.toMatch(/export\s+type\s+(true|false)\b/);
            expect(compiled.restSdkContent).not.toMatch(/export\s+type\s+(true|false)\b/);

            const { compileSdkFilesInMemory } = await import(
                "../../packages/dev/src/sdk"
            );
            const { diagnostics } = compileSdkFilesInMemory({
                "sdk.graphql.ts": compiled.sdkContent,
                "sdk.rest.ts": compiled.restSdkContent,
                "consumer.ts": `
                    import gqlSdk from "./sdk.graphql";
                    import restSdk from "./sdk.rest";

                    async function check() {
                        const q = await gqlSdk.query.flags({
                            alwaysTrue: true,
                            alwaysFalse: false,
                            both: true,
                            filter: false,
                        })(({ litTrue, litFalse, defaultTrue, defaultFalse }) => ({
                            litTrue,
                            litFalse,
                            defaultTrue,
                            defaultFalse,
                        }));
                        const _a: boolean = q.litTrue;
                        const _b: boolean = q.litFalse;
                        const _c: boolean = q.defaultTrue;
                        const _d: boolean = q.defaultFalse;

                        const r = await restSdk.getFlags({
                            onlyTrue: true,
                            onlyFalse: false,
                            either: false,
                        })(({ onlyTrue, onlyFalse, either, constTrue, constFalse }) => ({
                            onlyTrue,
                            onlyFalse,
                            either,
                            constTrue,
                            constFalse,
                        }));
                        const _e: boolean = r.constTrue;
                        const _f: boolean = r.constFalse;
                        return [_a, _b, _c, _d, _e, _f];
                    }
                    export { check };
                `,
            });
            const consumerErrors = diagnostics.filter(
                (d) => d.file?.fileName === "consumer.ts",
            );
            expect(
                consumerErrors.map((d) =>
                    typeof d.messageText === "string"
                        ? d.messageText
                        : d.messageText.messageText,
                ),
            ).toEqual([]);

            // Runtime execution preserves actual true/false values and defaults
            const restApp = require(compiled.resolversPath).createRestApp(
                async (req: Request) => ({ headers: req.headers }),
            );
            const respDefaults = await restApp.fetch(
                new Request("http://localhost/flags"),
            );
            expect(await respDefaults!.json()).toEqual({
                onlyTrue: true,
                onlyFalse: false,
                either: true,
                constTrue: true,
                constFalse: false,
            });
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });
});
