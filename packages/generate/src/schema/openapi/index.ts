import type {
    OperationMeta,
    ParameterMeta,
    SchemaMeta,
    TypeMeta,
} from "../../collector/types";
import {
    isNumericString,
    parseLiteral,
    queryParamEncoding,
    splitTopLevelUnion,
} from "../../utils/coerce";
import {
    isBinaryType,
    isResponseType,
    resolveRESTRequestPlan,
    resolveRESTResponsePlan,
} from "../../utils/rest-media";
import { normalizeTypename, purifyTypename } from "../../utils/typename";

export type OpenAPISchema = {
    openapi: string;
    info: { title: string; version: string };
    paths: Record<string, Record<string, unknown>>;
    components: { schemas: Record<string, unknown> };
};

const UNKNOWN_OBJECT_SCHEMA: Record<string, unknown> = {
    type: "object",
    additionalProperties: true,
};

const RECORD_RE = /^Record<\s*string\s*,\s*([\s\S]+)\s*>$/;
const INDEX_SIG_RE =
    /^\{\s*\[\s*[A-Za-z_$][\w$]*\s*:\s*string\s*\]\s*:\s*([\s\S]+)\s*\}$/;
const UNKNOWN_RECORD_RE =
    /^record<\s*string\s*\|\s*number\s*\|\s*symbol\s*,\s*unknown\s*>$/i;

export class GeneratorSchemaOpenAPI {
    public static ScalarTypeMap: Map<string, string> = new Map([
        ["string", "string"],
        ["number", "number"],
        ["boolean", "boolean"],
        ["true", "boolean"],
        ["false", "boolean"],
        ["float", "number"],
        ["int", "integer"],
        ["integer", "integer"],
    ]);

    constructor(private readonly schemaMeta: SchemaMeta) {}

    private jsonPrimitive(kind: string): { type: string; format?: string } {
        if (kind === "integer") return { type: "integer", format: "int32" };
        if (kind === "number") return { type: "number", format: "double" };
        return { type: kind };
    }

    private primitiveSchema(
        type: TypeMeta,
    ): { type: string; format?: string } | undefined {
        const raw = purifyTypename(type.name).toLowerCase();
        const ts = (type.scalarTSType ?? type.tsTypeName ?? "")
            .replace(/[!\[\]]/g, "")
            .toLowerCase();
        const mapped =
            GeneratorSchemaOpenAPI.ScalarTypeMap.get(raw) ??
            GeneratorSchemaOpenAPI.ScalarTypeMap.get(ts);
        return mapped ? this.jsonPrimitive(mapped) : undefined;
    }

    private isBuiltinPrimitive(type: TypeMeta): boolean {
        if (
            type.isEnum ||
            type.isUnion ||
            type.isObject ||
            type.isInput ||
            type.isTuple
        ) {
            return false;
        }
        return !!this.primitiveSchema(type);
    }

    private isDateTimeType(
        type: TypeMeta,
        name = normalizeTypename(type.name),
    ): boolean {
        return [name, purifyTypename(type.name), type.scalarTSType, type.tsTypeName]
            .filter(Boolean)
            .some((s) => {
                const lower = purifyTypename(String(s)).toLowerCase();
                return lower === "date" || lower === "datetime";
            });
    }

    private isFreeFormUnknown(type: TypeMeta): boolean {
        const name = purifyTypename(type.name).toLowerCase();
        const ts = (type.scalarTSType ?? type.tsTypeName ?? "").trim();
        const tsLower = ts.toLowerCase();
        return (
            !type.name ||
            name === "any" ||
            name === "unknown" ||
            tsLower === "any" ||
            tsLower === "unknown" ||
            UNKNOWN_RECORD_RE.test(ts)
        );
    }

    private tsTypeExpression(type: TypeMeta): string | undefined {
        const raw = type.scalarTSType ?? type.tsTypeName;
        return raw ? raw.replace(/!$/g, "").trim() : undefined;
    }

    private literalUnionSchema(ts: string): Record<string, unknown> | undefined {
        const parts = splitTopLevelUnion(ts).filter(Boolean);
        if (!parts.length) return undefined;
        const values = parts.map(parseLiteral);
        if (values.some((v) => v === undefined)) return undefined;
        const literals = values as (string | number | boolean)[];
        if (literals.length === 1) return { const: literals[0] };

        const kinds = new Set(literals.map((v) => typeof v));
        return kinds.size === 1
            ? { type: [...kinds][0], enum: literals }
            : { enum: literals };
    }

    private schemaFromTSTypeExpression(
        ts: string,
    ): Record<string, unknown> | undefined {
        const trimmed = ts.trim();
        if (!trimmed) return undefined;

        const lower = purifyTypename(trimmed).toLowerCase();
        if (lower === "date" || lower === "datetime") {
            return { type: "string", format: "date-time" };
        }

        const primitive = GeneratorSchemaOpenAPI.ScalarTypeMap.get(lower);
        if (primitive && !trimmed.includes("|") && !trimmed.includes("<")) {
            return this.jsonPrimitive(primitive);
        }

        const recordMatch =
            trimmed.match(RECORD_RE) ?? trimmed.match(INDEX_SIG_RE);
        if (recordMatch) {
            const valTs = recordMatch[1].trim();
            const valLower = valTs.toLowerCase();
            const additionalProperties =
                valLower === "any" || valLower === "unknown"
                    ? true
                    : (this.schemaFromTSTypeExpression(valTs) ?? true);
            return { type: "object", additionalProperties };
        }

        return this.literalUnionSchema(trimmed);
    }

    private customScalarSchema(
        type: TypeMeta,
        name: string,
    ): Record<string, unknown> {
        const tsType = this.tsTypeExpression(type) ?? name;
        const base = this.isDateTimeType(type, name)
            ? { type: "string", format: "date-time" }
            : (this.schemaFromTSTypeExpression(tsType) ??
              this.primitiveSchema(type) ?? { type: "string" });

        const description = type.description?.trim();
        return {
            ...base,
            ...(description ? { description } : {}),
            "x-typescript-type": tsType,
        };
    }

    private objectFields(
        type: TypeMeta,
    ): TypeMeta["fields"] | TypeMeta["inputFields"] {
        if (type.isInput && type.inputFields?.length) return type.inputFields;
        if (type.fields?.length) return type.fields;
        if (type.inputFields?.length) return type.inputFields;
        return [];
    }

    private tupleSchema(
        type: TypeMeta,
        schemas: Record<string, unknown>,
        visited: Set<string>,
    ): Record<string, unknown> {
        const fields = type.fields ?? [];
        const prefixItems = fields.map((field) => {
            let item = this.jsonSchema(field.type, schemas, visited);
            // Samarium gathers prefix items as required and only keeps null
            // on the element schema, so an optional slot is encoded as nullable.
            if (field.type.isOptional && !field.type.isNullable) {
                item = this.nullable(item, true);
            }
            const labeled =
                field.name && !String(field.name).startsWith("_idx_");
            if (
                !labeled ||
                !item ||
                typeof item !== "object" ||
                Array.isArray(item)
            ) {
                return item;
            }
            return {
                ...(item as Record<string, unknown>),
                title: field.name,
                ...(field.description ? { description: field.description } : {}),
            };
        });

        const firstOptional = fields.findIndex((f) => f.type.isOptional);
        const minItems = firstOptional === -1 ? fields.length : firstOptional;

        return {
            type: "array",
            ...(prefixItems.length ? { prefixItems, items: false } : {}),
            ...(fields.length ? { minItems, maxItems: fields.length } : {}),
            ...(type.description ? { description: type.description } : {}),
        };
    }

    private objectSchema(
        type: TypeMeta,
        fields: TypeMeta["fields"] | TypeMeta["inputFields"],
        schemas: Record<string, unknown>,
        visited: Set<string>,
    ): Record<string, unknown> {
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const field of fields) {
            properties[field.name] = this.jsonSchema(
                field.type,
                schemas,
                visited,
            );
            if (!field.type.isOptional) required.push(field.name);
        }
        return {
            type: "object",
            properties,
            ...(required.length ? { required } : {}),
            ...(type.description ? { description: type.description } : {}),
        };
    }

    private nullable(schema: unknown, isNullable: boolean): unknown {
        if (
            !isNullable ||
            !schema ||
            typeof schema !== "object" ||
            Array.isArray(schema)
        ) {
            return schema;
        }
        const record = schema as Record<string, unknown>;
        const compound =
            "$ref" in record ||
            "anyOf" in record ||
            "oneOf" in record ||
            "allOf" in record ||
            "prefixItems" in record ||
            "properties" in record;
        // OAS 3.1: singular `type` uses `[T, "null"]`; compound schemas use an `anyOf` null arm.
        if (!compound && typeof record.type === "string") {
            return { ...record, type: [record.type, "null"] };
        }
        return { anyOf: [record, { type: "null" }] };
    }

    /**
     * List-wrap `schema` (the element when `listDepth > 0`) and apply
     * nullability. Element null stays on `items`; value null wraps the list.
     */
    private emit(
        schema: unknown,
        type: TypeMeta,
        inner: TypeMeta,
        listDepth: number,
    ): unknown {
        let wrapped =
            listDepth > 0 ? this.nullable(schema, !!inner.isNullable) : schema;
        for (let i = 0; i < listDepth; i++) {
            wrapped = { type: "array", items: wrapped };
        }
        const ownNullable =
            listDepth > 0 ? !!type.isNullable : !!inner.isNullable;
        return this.nullable(wrapped, ownNullable);
    }

    private jsonSchema(
        type: TypeMeta,
        schemas: Record<string, unknown>,
        visited: Set<string> = new Set(),
    ): unknown {
        const listDepth = type.isList;
        const inner =
            type.ofType && listDepth && type.ofType !== type
                ? { ...type.ofType, isList: 0 }
                : { ...type, isList: 0 };

        if (isBinaryType(inner) || isResponseType(inner)) {
            return this.emit(
                { type: "string", format: "binary" },
                type,
                inner,
                listDepth,
            );
        }

        const primitive = this.primitiveSchema(inner);
        if (this.isBuiltinPrimitive(inner) && primitive) {
            return this.emit(primitive, type, inner, listDepth);
        }

        const name = normalizeTypename(inner.name);
        if (this.isFreeFormUnknown(inner) && !name) {
            return this.emit(UNKNOWN_OBJECT_SCHEMA, type, inner, listDepth);
        }

        if (name) {
            if (schemas[name] || visited.has(name)) {
                return this.emit(
                    { $ref: `#/components/schemas/${name}` },
                    type,
                    inner,
                    listDepth,
                );
            }
            visited.add(name);
        }

        const emitNamed = (schema: Record<string, unknown>) => {
            if (name) {
                schemas[name] = schema;
                return this.emit(
                    { $ref: `#/components/schemas/${name}` },
                    type,
                    inner,
                    listDepth,
                );
            }
            return this.emit(schema, type, inner, listDepth);
        };

        const withDesc = (schema: Record<string, unknown>) =>
            inner.description
                ? { ...schema, description: inner.description }
                : schema;

        if (this.isDateTimeType(inner, name)) {
            return emitNamed(this.customScalarSchema(inner, name || "Date"));
        }

        if (this.isFreeFormUnknown(inner)) {
            return emitNamed(withDesc(UNKNOWN_OBJECT_SCHEMA));
        }

        if (inner.isEnum) {
            const values = inner.enumValues.map((v) => v.name);
            const numeric = values.length > 0 && values.every(isNumericString);
            return emitNamed(
                withDesc({
                    type: numeric ? "number" : "string",
                    enum: numeric ? values.map(Number) : values,
                }),
            );
        }

        if (inner.isTuple) {
            return emitNamed(this.tupleSchema(inner, schemas, visited));
        }

        if (inner.isUnion && inner.possibleTypes.length) {
            return emitNamed(
                withDesc({
                    anyOf: inner.possibleTypes.map((pt) =>
                        this.jsonSchema(pt, schemas, visited),
                    ),
                }),
            );
        }

        const fields = this.objectFields(inner);
        if (fields.length && !inner.isScalar) {
            return emitNamed(
                this.objectSchema(inner, fields, schemas, visited),
            );
        }

        if (inner.isScalar || inner.scalarTSType || inner.isUnion) {
            const schemaName = name || purifyTypename(inner.name) || "Scalar";
            return emitNamed(this.customScalarSchema(inner, schemaName));
        }

        return emitNamed(withDesc(primitive ?? UNKNOWN_OBJECT_SCHEMA));
    }

    private argsObjectSchema(
        args: ParameterMeta[],
        schemas: Record<string, unknown>,
    ): unknown {
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const arg of args) {
            properties[arg.name] = this.jsonSchema(arg.type, schemas);
            if (!arg.type.isOptional) required.push(arg.name);
        }
        return {
            type: "object",
            properties,
            ...(required.length ? { required } : {}),
        };
    }

    private queryParameter(
        arg: ParameterMeta,
        schemas: Record<string, unknown>,
    ): Record<string, unknown> {
        const base: Record<string, unknown> = {
            name: arg.name,
            in: "query",
            required: !arg.type.isOptional,
            ...(arg.description ? { description: arg.description } : {}),
        };
        const encoding = queryParamEncoding(arg.type);
        const schema = this.jsonSchema(arg.type, schemas);
        if (encoding.kind === "deepObject") {
            return { ...base, style: "deepObject", explode: true, schema };
        }
        if (encoding.kind === "json") {
            return { ...base, content: { "application/json": { schema } } };
        }
        return { ...base, schema };
    }

    private operationId(operation: OperationMeta): string {
        const method = operation.rest?.method.toLowerCase() ?? "get";
        const name = operation.name;
        if (!name) return method;
        return `${method}${name.charAt(0).toUpperCase()}${name.slice(1)}`;
    }

    private isNamedCustomScalar(type: TypeMeta): boolean {
        if (
            !type.name ||
            type.isList ||
            type.restSpecialType ||
            this.isBuiltinPrimitive(type)
        ) {
            return false;
        }
        if (this.isDateTimeType(type)) return true;
        return (
            type.isScalar &&
            !type.isEnum &&
            !type.isUnion &&
            !type.isObject &&
            !type.isInput &&
            !type.isTuple
        );
    }

    public generateSchema(): OpenAPISchema {
        const schemas: Record<string, unknown> = {};
        const paths: Record<string, Record<string, unknown>> = {};

        for (const operation of this.schemaMeta.operations) {
            if (!operation.rest) continue;

            const { method, path } = operation.rest;
            const lowerMethod = method.toLowerCase();
            const isQueryMethod = method === "GET" || method === "DELETE";
            const reqPlan = resolveRESTRequestPlan(operation);
            const resPlan = resolveRESTResponsePlan(operation);

            let responses: Record<string, unknown>;
            if (resPlan.kind === "empty") {
                responses = {
                    "204": {
                        description: "No Content",
                    },
                };
            } else if (resPlan.kind === "response") {
                const schema =
                    resPlan.schemaKind === "text"
                        ? { type: "string" }
                        : resPlan.schemaKind === "json"
                          ? UNKNOWN_OBJECT_SCHEMA
                          : { type: "string", format: "binary" };
                responses = {
                    "200": {
                        description: "Successful response",
                        content: {
                            [resPlan.mediaType]: { schema },
                        },
                    },
                };
            } else if (resPlan.kind === "binary") {
                responses = {
                    "200": {
                        description: "Successful response",
                        content: {
                            [resPlan.mediaType]: {
                                schema: this.nullable(
                                    { type: "string", format: "binary" },
                                    !!operation.type.isNullable,
                                ),
                            },
                        },
                    },
                };
            } else {
                responses = {
                    "200": {
                        description: "Successful response",
                        content: {
                            [resPlan.mediaType]: {
                                schema: this.jsonSchema(
                                    resPlan.payloadType,
                                    schemas,
                                ),
                            },
                        },
                    },
                };
            }

            const operationDoc: Record<string, unknown> = {
                operationId: this.operationId(operation),
                ...(operation.description
                    ? { description: operation.description }
                    : {}),
                responses,
            };

            if (operation.args.length) {
                if (isQueryMethod) {
                    operationDoc.parameters = operation.args.map((arg) =>
                        this.queryParameter(arg, schemas),
                    );
                } else if (reqPlan.kind === "json") {
                    operationDoc.requestBody = {
                        required: operation.args.some(
                            (a) => !a.type.isOptional,
                        ),
                        content: {
                            [reqPlan.mediaType]: {
                                schema: this.argsObjectSchema(
                                    operation.args,
                                    schemas,
                                ),
                            },
                        },
                    };
                } else if (reqPlan.kind === "multipart") {
                    operationDoc.requestBody = {
                        required: operation.args.some(
                            (a) => !a.type.isOptional,
                        ),
                        content: {
                            "multipart/form-data": {
                                schema: this.argsObjectSchema(
                                    operation.args,
                                    schemas,
                                ),
                            },
                        },
                    };
                } else if (
                    reqPlan.kind === "binary" ||
                    reqPlan.kind === "text"
                ) {
                    const arg = operation.args[0]!;
                    operationDoc.requestBody = {
                        required: reqPlan.required,
                        content: {
                            [reqPlan.mediaType]: {
                                schema: this.jsonSchema(arg.type, schemas),
                            },
                        },
                    };
                }
            }

            paths[path] = {
                ...(paths[path] ?? {}),
                [lowerMethod]: operationDoc,
            };
        }

        for (const type of this.schemaMeta.types) {
            if (!this.isNamedCustomScalar(type)) continue;
            const name = normalizeTypename(type.name);
            if (name && !schemas[name]) {
                this.jsonSchema({ ...type, isList: 0 }, schemas);
            }
        }

        return {
            openapi: "3.1.0",
            info: {
                title: "Cobalt API",
                version: "0.0.0",
            },
            paths,
            components: { schemas },
        };
    }
}
