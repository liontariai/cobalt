import fs from "fs";
import path from "path";
import { initializeAndCompile } from "../../packages/dev/src/commands/shared";
import { makeGraphQLHandler } from "../../packages/dev/src/util";
import { createHandler } from "graphql-sse/lib/use/fetch";

const requestUrl = (input: string | URL | Request) =>
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const artifactBaseName = (dir: string, operationFilesGlob?: string) =>
    `${path
        .join(dir, operationFilesGlob?.replaceAll("/**/", "").replaceAll("*.ts", "") ?? "")
        .replace("./", "")
        .replaceAll(path.sep, ".")}`.replaceAll("..", ".");

const findCtxDir = async (dir: string) => {
    let ctxDir: string = dir;
    let tries = 0;
    const searchCtxDirs = [];
    do {
        if (await Bun.file(path.join(ctxDir, "ctx.ts")).exists()) {
            break;
        }
        ctxDir = path.resolve(ctxDir, "..");
        searchCtxDirs.push(ctxDir);
        tries++;
    } while (tries < 10);
    if (!(await Bun.file(path.join(ctxDir, "ctx.ts")).exists())) {
        throw new Error(
            `ctx.ts not found from ${dir}. Looked in: ${[dir, ...searchCtxDirs].join("\n\t")}`,
        );
    }
    return ctxDir;
};

export const compileTestDir = async (dir: string, options?: {
    operationFilesGlob?: string;
    typeFilesGlob?: string;
    appendOperationDir?: boolean;
    requireRestApp?: boolean;
}) => {
    const appendOperationDir = options?.appendOperationDir ?? true;
    const baseName = artifactBaseName(dir, options?.operationFilesGlob);
    const ctxDir = await findCtxDir(dir);

    const compiled = await initializeAndCompile(
        {
            dir: appendOperationDir ? path.join(dir, "operations") : dir,
            port: 4000,
            pretty: true,
            sdkOut: path.join(ctxDir, ".sdks", `${baseName}.ts`),
            operationFilesGlob: options?.operationFilesGlob,
            typeFilesGlob: options?.typeFilesGlob,
            $$typesSymbol: "$$types",
            onFileCollected: async (file, meta) => {
                const typesDir = path.join(ctxDir, ".types", `${baseName}.$$types`);
                const relativeTypesDir = path.relative(path.dirname(file), typesDir);

                if (
                    ("type" in meta && meta.type.isUnion) ||
                    ("isUnion" in meta &&
                        meta.isUnion &&
                        !meta.isInput &&
                        !meta.possibleTypes.some((pt) => pt.isScalar || pt.isEnum) &&
                        meta.isObject)
                ) {
                    const content = fs.readFileSync(file, "utf-8");
                    let newContent = content;
                    if (!content.includes(`import type { $$types } from`)) {
                        newContent = `import type { $$types } from "${relativeTypesDir}";\n${content}`;
                    }
                    fs.writeFileSync(file, newContent);
                }
            },
        },
        undefined,
        true,
        {
            writeGqlSchemaOut: async (outpath: string, schema: string) => {
                await Bun.write(path.join(ctxDir, ".schemas", `${baseName}.graphql`), schema);
                return outpath;
            },
            writeOpenapiSchemaOut: async (outpath: string, openapi: unknown) => {
                await Bun.write(
                    path.join(ctxDir, ".schemas", `${baseName}.openapi.json`),
                    JSON.stringify(openapi, null, 2),
                );
                return outpath;
            },
            writeResolversOut: async (outpath: string, entrypoint: string) => {
                const outfile = path.join(ctxDir, ".resolvers", `${baseName}.resolvers.ts`);
                await Bun.write(
                    Bun.file(outfile),
                    entrypoint.replace(
                        '"@cobalt27/runtime"',
                        `"${Bun.resolveSync("@cobalt27/runtime", process.cwd())}"`,
                    ),
                );
                return outfile;
            },
            writeTypesOut: async (outpath: string, tsTypes: Record<string, string>) => {
                const typesBasePath = path.join(ctxDir, ".types", `${baseName}.$$types`);

                for (const [fname, _fcontent] of Object.entries(tsTypes)) {
                    let fcontent = _fcontent;
                    if (fname === "index") {
                        fcontent = `export namespace $$types { ${_fcontent} }`;
                    }
                    await Bun.write(Bun.file(path.join(typesBasePath, `${fname}.ts`)), fcontent);
                }
                return typesBasePath;
            },
        },
    );

    const ctx = require(compiled.ctxFile).default as CobaltCtxFactory;
    const ctxFactory = async (req: Request): Promise<any> => ({
        headers: req.headers,
        ...(await ctx({
            headers: req.headers as any,
        })),
    });

    const graphqlHandler = compiled.gqlSchema
        ? makeGraphQLHandler(compiled.gqlSchema, ctxFactory as any)
        : undefined;
    const sse = compiled.gqlSchema
        ? createHandler({ schema: compiled.gqlSchema, context: ctxFactory as any })
        : undefined;

    await compiled.writeSdkOut();
    await compiled.writeRestSdkOut();
    await compiled.writeGqlSchemaOut();
    await compiled.writeOpenapiSchemaOut();
    await compiled.writeTypesOut();

    if (require.cache[compiled.resolversPath]) {
        delete require.cache[compiled.resolversPath];
    }
    const resolvers = require(compiled.resolversPath) as {
        createRestApp?: (
            ctxFactory: (req: Request) => Promise<any>,
        ) => {
            fetch: (req: Request) => Promise<Response | undefined>;
            app?: unknown;
        };
    };
    const restApp = resolvers.createRestApp?.(ctxFactory);
    if (options?.requireRestApp && !restApp) {
        throw new Error("createRestApp was not generated");
    }

    const configureSdk = async (sdk: any) => {
        if (!sdk?.init) return sdk;
        sdk.init({
            fetcher: async (input: string | URL | Request, init?: RequestInit) => {
                const url = requestUrl(input);
                const req = new Request(url, init);
                const accept = new Headers(init?.headers).get("accept") ?? "";
                const pathname = new URL(url, "http://localhost").pathname;

                if (sse && accept.includes("text/event-stream")) {
                    return await sse(req);
                }
                if (graphqlHandler && pathname.endsWith("/graphql")) {
                    return await graphqlHandler(req);
                }
                if (restApp) {
                    const restResp = await restApp.fetch(req);
                    if (restResp) return restResp;
                }
                if (graphqlHandler) {
                    return await graphqlHandler(req);
                }
                throw new Error(`No handler for ${url}`);
            },
            sseFetchTransform: async (input: string, init: RequestInit) => {
                return [input, init];
            },
        });
        return sdk;
    };

    return {
        ...compiled,
        schema: compiled.gql,
        ctxFactory,
        restApp,
        graphqlHandler,
        sse,
        configureSdk,
        schemaFile: path.join(ctxDir, ".schemas", `${baseName}.graphql`),
        openApiFile: path.join(ctxDir, ".schemas", `${baseName}.openapi.json`),
    };
};

export const makeHandlerFromDir = async (
    dir: string,
    options?: { operationFilesGlob?: string; typeFilesGlob?: string },
    appendOperationDir = true,
) => {
    const { configureSdk } = await compileTestDir(dir, { ...options, appendOperationDir });
    return configureSdk;
};

type RestApp = {
    fetch: (req: Request) => Promise<Response | undefined>;
    app?: unknown;
};

type CompileTestDirResult = Awaited<ReturnType<typeof compileTestDir>>;

export const compileRestDir = async (
    dir: string,
): Promise<Omit<CompileTestDirResult, "restApp"> & { restApp: RestApp }> => {
    const result = await compileTestDir(dir, { requireRestApp: true });
    return { ...result, restApp: result.restApp as RestApp };
};
