import fs from "fs";
import path from "path";

import { Collector, gatherMetaFromOperationsDir } from "./collector";
import { GeneratorSchemaGQL } from "./schema/graphql";
import { GeneratorSchemaOpenAPI, type OpenAPISchema } from "./schema/openapi";
import { isRESTOperation, partitionSchemaMeta } from "./schema/partition";
import type { CodegenOptions, OperationMeta, SchemaMeta, TypeMeta } from "./collector/types";
import { normalizeTypename } from "./utils/typename";
import { argCoerceKind, queryParamEncoding } from "./utils/coerce";
import {
    assertNoRESTTypesInGraphQL,
    resolveRESTRequestPlan,
    resolveRESTResponsePlan,
} from "./utils/rest-media";

import { parse, Lang } from "@ast-grep/napi";
export class Generator {
    constructor() { }

    private generateTSTypesFile(schemaMeta: SchemaMeta) {
        const typesFiles: Record<string, string> = {};

        const typeNames = new Set<string>();
        const unionTypeNames = new Set<string>();
        const unionTypeImports = new Set<string>();

        const makeTypeFields = (t: TypeMeta) => {
            const fieldDefs: string[] = [];
            for (const field of t.fields) {
                let fieldArgs = "";
                if (field.args?.length) {
                    fieldArgs = `(${field.args.map(
                        (a) => `${a.name}: ${a.type.tsTypeName}`,
                    )}) => `;
                }

                fieldDefs.push(
                    `${field.description ? `/*\n${field.description}\n*/` : ""}${field.name}: ${fieldArgs}${field.type.tsTypeName}`,
                );
            }
            return fieldDefs;
        };

        for (const extType of schemaMeta.extendedTypes) {
            extType.name = normalizeTypename(extType.name);

            const fieldDefs = makeTypeFields(extType);
            const tsTypeFileContent = `
                ${extType.description ? `/*\n${extType.description}\n*/` : ""}
                export type ${extType.name} = {
                    ${fieldDefs.join("\n")}
                }
            `;

            typesFiles[extType.name] = tsTypeFileContent;
            typeNames.add(extType.name);
        }

        for (const unionType of schemaMeta.types.filter((t) => t.isUnion)) {
            if (unionType.isInput) continue;

            unionType.name = normalizeTypename(unionType.name);

            const makeTypeFile = (type: TypeMeta) => {
                type.name = normalizeTypename(type.name);

                const types: string[] = [];
                const fieldDefs = makeTypeFields(type);
                const tsTypeFileContent = `
                    ${type.description ? `/*\n${type.description}\n*/` : ""}
                    export type ${type.name.replaceAll("!", "")} = {
                        ${fieldDefs.join("\n")}
                    }
                `;

                typesFiles[type.name.replaceAll("!", "")] = tsTypeFileContent;
                types.push(type.name.replaceAll("!", ""));
                return type.name.replaceAll("!", "");
            };

            const typeDefs: string[] = [];
            for (const type of unionType.possibleTypes) {
                const t = makeTypeFile(type);
                typeDefs.push(t);
                unionTypeImports.add(t);
            }

            const tsTypeFileContent = `
                ${typeDefs
                    .map(
                        (typeName) =>
                            `import type { ${typeName} } from "./${typeName}";`,
                    )
                    .join("\n")}
                
                ${unionType.description ? `/*\n${unionType.description}\n*/` : ""}
                export type ${unionType.name.replaceAll("!", "")} = ${typeDefs.join(" | ")};
                export type ${unionType.name.replaceAll("!", "")}ResolveToTypename = ${typeDefs.map((td) => `"${td}"`).join(" | ")};
            `;
            typesFiles[unionType.name.replaceAll("!", "")] = tsTypeFileContent;

            unionTypeNames.add(unionType.name.replaceAll("!", ""));
        }

        typesFiles["index"] = `
            export type Types = {
                ${Array.from(typeNames)
                .map(
                    (typeName) =>
                        `${typeName}: import("./${typeName}").${typeName},`,
                )
                .join("\n")}
            }
            export type Unions = {
                ${Array.from(unionTypeNames)
                .map(
                    (typeName) =>
                        `${typeName}: import("./${typeName}").${typeName},`,
                )
                .join("\n")}
            }
            export type UnionsResolveToTypename = {
                ${Array.from(unionTypeNames)
                .map(
                    (typeName) =>
                        `${typeName}: import("./${typeName}").${typeName}ResolveToTypename,`,
                )
                .join("\n")}
            }
        `;

        return typesFiles;
    }

    private syncUnionOperationResolveTypeFunctions(
        schemaMeta: SchemaMeta,
        options: { $$typesSymbol?: string } = {},
    ) {
        const $$typesSymbol = options.$$typesSymbol ?? 'import("$$types")';

        for (const operation of schemaMeta.operations) {
            if (
                operation.type.isUnion &&
                !operation.type.isScalar &&
                operation.type.isObject &&
                !operation.type.possibleTypes.some(
                    (pt) => pt.isScalar || pt.isEnum,
                )
            ) {
                const pureOpTypeName = normalizeTypename(operation.type.name);
                const code = fs.readFileSync(operation.file, "utf-8");
                const ast = parse(Lang.TypeScript, code);
                const root = ast.root();

                // Find the operation function (e.g., export function Query(...))
                // Handle regular, async, and async generator functions
                const operationName = operation.operation;
                const patterns = [
                    `export async function* ${operationName}($$$ARGS)$$$RET { $$$BODY }`,
                    `export async function ${operationName}($$$ARGS)$$$RET { $$$BODY }`,
                    `export function ${operationName}($$$ARGS)$$$RET { $$$BODY }`,
                ];

                const operationFunctionMatch = patterns
                    .map((pattern) => root.find(pattern))
                    .find(Boolean);
                if (!operationFunctionMatch) continue;

                // Find if resolveType already exists for this operation
                // Search for any .resolveType assignment and check if it matches our operation
                const resolveTypePattern =
                    "$OP.resolveType = ($PARAMS): $RET => $BODY";
                const allResolveTypeMatches = root.findAll(resolveTypePattern);
                const resolveTypeMatch =
                    allResolveTypeMatches.find((match) => {
                        const opMatch = match.getMatch("OP");
                        return opMatch?.text() === operation.operation;
                    }) || null;

                const resolveTypeCode = [
                    "",
                    "// Your resolver returns a Union Type. Therefore you must provide a resolveType function that resolves the abstract union type to a concrete type by it's typename.",
                    "// The following fully-typed template has been added by cobalt. Please make sure it resolves correctly, like the types indicate.",
                    `${operation.operation}.resolveType = (value: ${$$typesSymbol}.Unions["${pureOpTypeName}"]): ${$$typesSymbol}.UnionsResolveToTypename["${pureOpTypeName}"] => {`,
                    `    switch(value){`,
                    `        default:`,
                    `            return "";`,
                    `    }`,
                    `};`,
                ].join("\n");

                let newCode: string;

                if (resolveTypeMatch) {
                    const args =
                        resolveTypeMatch.getMatch("PARAMS")?.text() || "";

                    const regexUnionTypeImport = new RegExp(
                        `${RegExp.escape($$typesSymbol)}\.Unions\\[(.*)\\]`,
                    );

                    const oldTypenameMatch =
                        regexUnionTypeImport.exec(args)?.[1];
                    const updatedResolveTypeWithBody = oldTypenameMatch
                        ? resolveTypeMatch
                            .text()
                            .replaceAll(
                                oldTypenameMatch.slice(1, -1),
                                pureOpTypeName,
                            )
                        : resolveTypeMatch.text();
                    const range = resolveTypeMatch.range();
                    newCode =
                        code.slice(0, range.start.index) +
                        updatedResolveTypeWithBody +
                        code.slice(range.end.index);
                } else {
                    // Insert resolveType right after the operation function
                    const range = operationFunctionMatch.range();
                    const insertPosition = range.end.index;
                    newCode =
                        code.slice(0, insertPosition) +
                        "\n" +
                        resolveTypeCode +
                        code.slice(insertPosition);
                }

                fs.writeFileSync(operation.file, newCode, "utf-8");
            }
        }
    }

    private syncUnionTypeResolveTypeFunction(
        unionType: TypeMeta,
        file: string,
        options: { createFile?: boolean; $$typesSymbol?: string } = {},
    ) {
        if (
            unionType.isUnion &&
            !unionType.isScalar &&
            unionType.isObject &&
            !unionType.isInput &&
            !unionType.possibleTypes.some((pt) => pt.isScalar || pt.isEnum)
        ) {
            if (!fs.existsSync(file) && options.createFile) {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, "", "utf-8");
            }

            const $$typesSymbol = options.$$typesSymbol ?? 'import("$$types")';

            const pureOpTypeName = normalizeTypename(unionType.name);
            const code = fs.readFileSync(file, "utf-8");
            const ast = parse(Lang.TypeScript, code);
            const root = ast.root();

            // Find if resolveType already exists for this operation
            // Search for any .resolveType assignment and check if it matches our operation
            const resolveTypePattern =
                "export const resolveType = ($PARAMS): $RET => $BODY";
            const resolveTypeMatch = root.find(resolveTypePattern);

            const resolveTypeCode = [
                "",
                "// Your resolver returns a Union Type. Therefore you must provide a resolveType function that resolves the abstract union type to a concrete type by it's typename.",
                "// The following fully-typed template has been added by cobalt. Please make sure it resolves correctly, like the types indicate.",
                `export const resolveType = (value: ${$$typesSymbol}.Unions["${pureOpTypeName}"]): ${$$typesSymbol}.UnionsResolveToTypename["${pureOpTypeName}"] => {`,
                `    switch(value){`,
                `        default:`,
                `            return "";`,
                `    }`,
                `};`,
            ].join("\n");

            let newCode: string;

            if (resolveTypeMatch) {
                const args = resolveTypeMatch.getMatch("PARAMS")?.text() || "";

                const regexUnionTypeImport = new RegExp(
                    `${RegExp.escape($$typesSymbol)}\.Unions\\[(.*)\\]`,
                );

                const oldTypenameMatch = regexUnionTypeImport.exec(args)?.[1];
                const updatedResolveTypeWithBody = oldTypenameMatch
                    ? resolveTypeMatch
                        .text()
                        .replaceAll(
                            oldTypenameMatch.slice(1, -1),
                            pureOpTypeName,
                        )
                    : resolveTypeMatch.text();
                const range = resolveTypeMatch.range();
                newCode =
                    code.slice(0, range.start.index) +
                    updatedResolveTypeWithBody +
                    code.slice(range.end.index);
            } else {
                newCode = resolveTypeCode + "\n" + code;
            }

            fs.writeFileSync(file, newCode, "utf-8");
        }
    }

    public async generate(operationsDir: string, options: CodegenOptions = {}) {
        const serverDir = path.resolve(operationsDir, "..");
        const typesDir = path.join(serverDir, "types");
        const unionsDir = path.join(serverDir, "unions");

        const collector = new Collector();
        const schemaMeta = await gatherMetaFromOperationsDir(operationsDir, options, collector);
        assertNoRESTTypesInGraphQL(schemaMeta.operations);
        const { graphql: gqlMeta, rest: restMeta } = partitionSchemaMeta(schemaMeta);

        const typesFiles = this.generateTSTypesFile(gqlMeta);
        this.syncUnionOperationResolveTypeFunctions(gqlMeta, {
            $$typesSymbol: options.$$typesSymbol ?? 'import("$$types")',
        });

        const schema = new GeneratorSchemaGQL(gqlMeta).generateSchema();
        const openapi: OpenAPISchema | undefined =
            restMeta.operations.length > 0
                ? new GeneratorSchemaOpenAPI(restMeta).generateSchema()
                : undefined;

        const opsImports: string[] = [];
        const extTypesImports: string[] = [];
        const unionTypesImports: string[] = [];

        const queries: Map<string, OperationMeta> = new Map();
        const mutations: Map<string, OperationMeta> = new Map();
        const subscriptions: Map<string, OperationMeta> = new Map();
        const restOperations: OperationMeta[] = [];
        const extendedTypes: string[] = [];

        const unionTypes: { typeName: string; importName: string }[] = [];

        for (const operation of schemaMeta.operations) {
            opsImports.push(
                `import { ${operation.operation} as ${operation.operation}_${operation.name} } from "${path.resolve(operationsDir, operation.file)}";`,
            );
            if (operation.operation === "Query") {
                queries.set(operation.name, operation);
            } else if (operation.operation === "Mutation") {
                mutations.set(operation.name, operation);
            } else if (operation.operation === "Subscription") {
                subscriptions.set(operation.name, operation);
            } else if (isRESTOperation(operation)) {
                restOperations.push(operation);
            }
        }

        const unionOps = new Set<string>();
        for (const unionOperation of gqlMeta.operations.filter(
            (o) =>
                o.type.isUnion &&
                !o.type.isScalar &&
                o.type.isObject &&
                !o.type.isInput &&
                !o.type.possibleTypes.some((pt) => pt.isScalar || pt.isEnum),
        )) {
            const typeName = normalizeTypename(unionOperation.type.name);

            if (unionOps.has(typeName)) continue;
            unionOps.add(typeName);

            const importName = `U_${unionOperation.operation}_${typeName}`;
            opsImports.push(
                `import { ${unionOperation.operation} as ${importName} } from "${path.resolve(operationsDir, unionOperation.file)}";`,
            );
            unionTypes.push({
                typeName,
                importName,
            });
        }
        for (const unionType of gqlMeta.types.filter(
            (t) =>
                t.isUnion &&
                !t.isScalar &&
                t.isObject &&
                !t.isInput &&
                !t.possibleTypes.some((pt) => pt.isScalar || pt.isEnum),
        )) {
            const typeName = normalizeTypename(unionType.name);

            if (unionOps.has(typeName)) continue;
            unionOps.add(typeName);

            const filename = path.join(unionsDir, `${typeName}.ts`);
            this.syncUnionTypeResolveTypeFunction(unionType, filename, {
                createFile: true,
                $$typesSymbol: options.$$typesSymbol,
            });

            const importName = `U_${typeName}`;
            unionTypesImports.push(
                `import * as ${importName} from "${path.resolve(unionsDir, `${typeName}.ts`)}";`,
            );
            unionTypes.push({
                typeName,
                importName,
            });

            if (options.onFileCollected) {
                await options.onFileCollected(filename, unionType, "union");
            }
        }

        for (const extType of gqlMeta.extendedTypes) {
            opsImports.push(
                `import * as T_${extType.name} from "${path.resolve(typesDir, `${extType.name}.ts`)}";`,
            );
            extendedTypes.push(extType.name);
        }

        const Query = `export const Query = {
            ${Array.from(queries.entries())
                .map(
                    ([name, operation]) =>
                        `${name}: makeGraphQLResolverFn(${operation.operation}_${name}, "${name}", ${operation.args.length ? `{ ${operation.args.map(a => `"${a.name}": ${a.index}`).join(", ")}}` : "{}"})`,
                )
                .join(",\n")}
        };`;
        const Mutation = `export const Mutation = {
            ${Array.from(mutations.entries())
                .map(
                    ([name, operation]) =>
                        `${name}: makeGraphQLResolverFn(${operation.operation}_${name}, "${name}", ${operation.args.length ? `{ ${operation.args.map(a => `"${a.name}": ${a.index}`).join(", ")}}` : "{}"})`,
                )
                .join(",\n")}
        };`;
        const Subscription = `export const Subscription = {
            ${Array.from(subscriptions.entries())
                .map(
                    ([name, operation]) =>
                        `${name}: makeGraphQLResolverFn(${operation.operation}_${name}, "${name}", ${operation.args.length ? `{ ${operation.args.map(a => `"${a.name}": ${a.index}`).join(", ")}}` : "{}"}, true)`,
                )
                .join(",\n")}
        };`;
        const ExtendedTypes = extendedTypes
            .map(
                (name) =>
                    `export const ${name} = Object.fromEntries([
                        ...Object.entries(T_${name}).map(([fieldName, fieldFunc]) => [fieldName, makeGraphQLFieldResolver(fieldFunc)]),
                        ["__typename", makeGraphQLFieldResolver(() => "${name}")],
                    ]);`,
            )
            .join("\n");

        const UnionTypes = unionTypes
            .map((u) => {
                if (extendedTypes.includes(u.typeName)) {
                    return `${u.typeName}.__resolveType = ${u.importName}.resolveType;`;
                }
                return `export const ${u.typeName} = {
                        __resolveType: ${u.importName}.resolveType,
                    }`;
            })
            .join("\n");

        const RestApp =
            restOperations.length > 0
                ? `export function createRestApp(ctxFactory) {
            return createRestHandler([
                ${restOperations
                    .map((operation) => {
                        const queryMethod =
                            operation.rest!.method === "GET" ||
                            operation.rest!.method === "DELETE";
                        const reqPlan = resolveRESTRequestPlan(operation);
                        const resPlan = resolveRESTResponsePlan(operation);

                        let argsMeta = "{}";
                        if (queryMethod && operation.args.length) {
                            argsMeta = `{ ${operation.args
                                .map((a) => {
                                    const encoding = queryParamEncoding(a.type);
                                    if (encoding.kind !== "deepObject") {
                                        return `"${a.name}": { index: ${a.index ?? 0}, coerce: "${encoding.kind}" }`;
                                    }
                                    const fields = Object.entries(
                                        encoding.fields,
                                    )
                                        .map(
                                            ([name, coerce]) =>
                                                `${JSON.stringify(name)}: "${coerce}"`,
                                        )
                                        .join(", ");
                                    return `"${a.name}": { index: ${a.index ?? 0}, coerce: "deepObject", fields: { ${fields} } }`;
                                })
                                .join(", ")} }`;
                        } else if (reqPlan.kind === "multipart") {
                            argsMeta = `{ ${Object.entries(reqPlan.fields)
                                .map(([name, field]) => {
                                    if (field.kind === "binary") {
                                        const coerce =
                                            field.binaryKind.toLowerCase();
                                        return `${JSON.stringify(name)}: { index: ${field.index}, coerce: "${coerce}"${field.isList ? ", isList: true" : ""}${field.required ? ", required: true" : ""} }`;
                                    }
                                    return `${JSON.stringify(name)}: { index: ${field.index}, coerce: "${field.coerce}"${field.required ? ", required: true" : ""} }`;
                                })
                                .join(", ")} }`;
                        } else if (reqPlan.kind === "json" && operation.args.length) {
                            argsMeta = `{ ${operation.args
                                .map(
                                    (a) =>
                                        `"${a.name}": { index: ${a.index ?? 0}, coerce: "${argCoerceKind(a.type)}" }`,
                                )
                                .join(", ")} }`;
                        }

                        const mediaParts: string[] = [];
                        if (reqPlan.kind === "multipart") {
                            mediaParts.push(
                                `request: { kind: "multipart", mediaType: "multipart/form-data" }`,
                            );
                        } else if (reqPlan.kind === "binary") {
                            mediaParts.push(
                                `request: { kind: "binary", mediaType: ${JSON.stringify(reqPlan.mediaType)}, binaryKind: ${JSON.stringify(reqPlan.binaryKind)}, index: ${reqPlan.index}, required: ${reqPlan.required} }`,
                            );
                        } else if (reqPlan.kind === "text") {
                            mediaParts.push(
                                `request: { kind: "text", mediaType: ${JSON.stringify(reqPlan.mediaType)}, index: ${reqPlan.index}, required: ${reqPlan.required} }`,
                            );
                        }

                        if (resPlan.kind === "binary") {
                            mediaParts.push(
                                `response: { kind: "binary", mediaType: ${JSON.stringify(resPlan.mediaType)} }`,
                            );
                        } else if (resPlan.kind === "response") {
                            mediaParts.push(`response: { kind: "response" }`);
                        } else if (resPlan.kind === "empty") {
                            mediaParts.push(`response: { kind: "empty" }`);
                        }

                        const mediaArg = mediaParts.length
                            ? `, { ${mediaParts.join(", ")} }`
                            : "";

                        return `{ method: "${operation.rest!.method}", path: "${operation.rest!.path}", handler: makeRESTResolverFn(${operation.operation}_${operation.name}, ${argsMeta}, "${operation.rest!.method}"${mediaArg}) },`;
                    })
                    .join("\n                ")}
            ], ctxFactory);
        }`
                : "";

        const runtimeImports = [
            queries.size > 0 ||
                mutations.size > 0 ||
                subscriptions.size > 0 ||
                extendedTypes.length > 0
                ? "makeGraphQLResolverFn, makeGraphQLFieldResolver"
                : "",
            restOperations.length > 0
                ? "createRestHandler, makeRESTResolverFn"
                : "",
        ]
            .filter(Boolean)
            .join(", ");

        const code = [
            runtimeImports &&
            `import { ${runtimeImports} } from "@cobalt27/runtime";`,
            ...opsImports,
            ...extTypesImports,
            ...unionTypesImports,
            queries.size > 0 && Query,
            mutations.size > 0 && Mutation,
            subscriptions.size > 0 && Subscription,
            extendedTypes.length > 0 && ExtendedTypes,
            unionTypes.length > 0 && UnionTypes,
            RestApp,
        ]
            .filter(Boolean)
            .join("\n");

        return {
            gql: schema,
            openapi,
            entrypoint: code,
            tsTypes: typesFiles,
            hasGraphQL: gqlMeta.operations.length > 0,
            hasREST: restMeta.operations.length > 0,
        };
    }
}
