import type { TypeMeta } from "../collector/types";

export type LeafCoerce = "string" | "number" | "boolean";
export type ArgCoerce = LeafCoerce | "json" | "deepObject";
export type QueryParamEncoding =
    | { kind: "deepObject"; fields: Record<string, LeafCoerce> }
    | { kind: LeafCoerce }
    | { kind: "json" };

export const isNumericString = (value: string) => /^-?\d+(\.\d+)?$/.test(value);

export const splitTopLevelUnion = (ts: string): string[] => {
    const parts: string[] = [];
    let current = "";
    let depth = 0;
    let quote: string | null = null;
    for (const ch of ts) {
        if (quote) {
            current += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === "<" || ch === "(" || ch === "[" || ch === "{") {
            depth++;
            current += ch;
            continue;
        }
        if (ch === ">" || ch === ")" || ch === "]" || ch === "}") {
            depth--;
            current += ch;
            continue;
        }
        if (ch === "|" && depth === 0) {
            parts.push(current.trim());
            current = "";
            continue;
        }
        current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
};

export const parseLiteral = (
    part: string,
): string | number | boolean | undefined => {
    const trimmed = part.trim();
    if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
        return trimmed.slice(1, -1);
    }
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (isNumericString(trimmed)) return Number(trimmed);
    return undefined;
};

const literalUnionLeafCoerce = (ts?: string): LeafCoerce | undefined => {
    if (!ts) return undefined;
    const expr = ts.replace(/!$/g, "").trim();
    if (!expr) return undefined;
    const parts = splitTopLevelUnion(expr).filter(Boolean);
    if (!parts.length) return undefined;
    const values = parts.map(parseLiteral);
    if (values.some((v) => v === undefined)) return undefined;
    const kinds = new Set(values.map((v) => typeof v));
    if (kinds.size !== 1) return undefined;
    const kind = [...kinds][0];
    if (kind === "string" || kind === "number" || kind === "boolean") {
        return kind;
    }
    return undefined;
};

const objectMembers = (type: TypeMeta) => {
    if (type.isInput && type.inputFields?.length) return type.inputFields;
    if (type.fields?.length) return type.fields;
    if (type.inputFields?.length) return type.inputFields;
    return [];
};

/**
 * One deepObject value. Samarium writes it with `String(value)`, so null,
 * dates, lists, unions, and nested objects cannot round-trip this way.
 */
const deepObjectLeafCoerce = (type: TypeMeta): LeafCoerce | undefined => {
    if (
        type.isNullable ||
        type.isList ||
        type.isTuple ||
        type.isUnion ||
        type.isObject ||
        type.isInput
    ) {
        return undefined;
    }
    const kind = argCoerceKind(type);
    if (kind === "string" || kind === "number" || kind === "boolean") {
        return kind;
    }
    return undefined;
};

/**
 * OAS `deepObject` + `explode` for a query object whose every field is one
 * primitive or enum. Otherwise the parameter stays `content.application/json`.
 */
export const deepObjectQueryFields = (
    type: TypeMeta,
): Record<string, LeafCoerce> | undefined => {
    if (type.isList || type.isTuple || type.isUnion) return undefined;
    const fields = objectMembers(type);
    if (!fields.length) return undefined;
    const out: Record<string, LeafCoerce> = {};
    for (const field of fields) {
        const coerce = deepObjectLeafCoerce(field.type);
        if (!coerce) return undefined;
        out[field.name] = coerce;
    }
    return out;
};

export const argCoerceKind = (type: TypeMeta): ArgCoerce => {
    if (
        type.isList ||
        type.isObject ||
        type.isUnion ||
        type.isTuple ||
        type.isInput
    ) {
        return "json";
    }

    if (type.isEnum) {
        const values = type.enumValues.map((value) => value.name);
        if (values.length > 0 && values.every(isNumericString)) return "number";
        return "string";
    }

    const raw = (type.scalarTSType ?? type.tsTypeName ?? type.name)
        .replace(/[!\[\]]/g, "")
        .trim()
        .toLowerCase();

    if (
        raw === "number" ||
        raw === "float" ||
        raw === "int" ||
        raw === "integer"
    ) {
        return "number";
    }
    if (raw === "boolean" || raw === "true" || raw === "false") return "boolean";
    if (raw === "string") return "string";

    const literalLeaf = literalUnionLeafCoerce(
        type.scalarTSType ?? type.tsTypeName,
    );
    if (literalLeaf) return literalLeaf;

    return "json";
};

/**
 * Single source of truth for how a REST query parameter is encoded in OpenAPI
 * and coerced at runtime.
 */
export const queryParamEncoding = (type: TypeMeta): QueryParamEncoding => {
    const deepFields = deepObjectQueryFields(type);
    if (deepFields) {
        return { kind: "deepObject", fields: deepFields };
    }
    const kind = argCoerceKind(type);
    if (kind === "string" || kind === "number" || kind === "boolean") {
        return { kind };
    }
    return { kind: "json" };
};
