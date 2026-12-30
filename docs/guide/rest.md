# REST Operations

In addition to GraphQL (`Query`, `Mutation`, `Subscription`), Cobalt lets any operation file export HTTP verb functions: `GET`, `POST`, `PUT`, `PATCH`, and `DELETE`.

Use REST operations when you need HTTP semantics, file uploads, file or CSV downloads, webhooks, or raw payloads—while keeping your regular CRUD and live updates on GraphQL. Cobalt infers the wire format and OpenAPI media types directly from your TypeScript parameter and return types, with zero extra configuration exports.

## JSON REST Operations

By default, REST operations work with JSON:

- **`GET` and `DELETE`** map parameters to query parameters (primitives, enums, flat `deepObject` filters, or JSON-encoded complex values).
- **`POST`, `PUT`, and `PATCH`** map parameters to a JSON object request body (`application/json`).
- Return values are serialized as `application/json` (or `204 No Content` for `void` / `undefined`).

```typescript
// server/operations/users.ts
export function GET(search?: string, limit?: number) {
    return {
        search: search ?? null,
        limit: limit ?? 10,
        items: ["Ada", "Grace"],
    };
}

export function POST(data: { name: string; email: string }) {
    return {
        id: "1",
        name: data.name,
        email: data.email,
    };
}
```

Calling from the generated SDK:

```typescript
const users = await sdk.getUsers({ search: "ada", limit: 5 })(
    ({ search, items }) => ({ search, items }),
);

const created = await sdk.postUsers({
    data: { name: "Ada", email: "ada@example.com" },
})(({ id, name }) => ({ id, name }));
```

## Multipart File Uploads

When a `POST`, `PUT`, or `PATCH` operation accepts **multiple parameters** and at least one is a binary type (`File`, `Blob`, `Uint8Array`, `ArrayBuffer`, or an array like `File[]`), Cobalt automatically infers `multipart/form-data`:

```typescript
// server/operations/todos/attachment.ts
export async function POST(todoId: string, file: File, note?: string) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
        todoId,
        filename: file.name,
        size: bytes.byteLength,
        note: note ?? null,
    };
}
```

Multipart uploads keep named fields in the generated SDK:

```typescript
const uploaded = await sdk.postTodosAttachment({
    todoId: "todo-1",
    file,
    note: "Receipt scan",
})(({ filename, size }) => ({ filename, size }));
```

Cobalt emits `multipart/form-data` in `schema.openapi.json` with `type: "string", format: "binary"` on the file property, parses `FormData` at runtime, coerces scalar/JSON fields, and returns `400` if the request `Content-Type` is not `multipart/form-data` or a binary field is not a file.

## Raw Single-Body Uploads (`$body`)

### Raw Binary Upload

When a `POST`, `PUT`, or `PATCH` operation has **a single binary parameter** (`File`, `Blob`, `Uint8Array`, or `ArrayBuffer`), Cobalt infers `application/octet-stream` as a single raw request body:

```typescript
// server/operations/todos/import.ts
export async function POST($body: File) {
    const text = await $body.text();
    const rows = text.trim().split("\n").slice(1);
    return { imported: rows.length };
}
```

In the generated TypeScript SDK, a single non-object request body is always passed on `$body`:

```typescript
const result = await sdk.postTodosImport({
    $body: file, // File | Blob | ArrayBuffer | Uint8Array
})(({ imported }) => ({ imported }));
```

### Raw Text Upload

Plain string parameters like `POST(name: string)` stay JSON object bodies (`{ name: string }`). To accept a raw text request body (`text/plain`, `text/csv`, etc.), name the single string parameter `$body`:

```typescript
// server/operations/todos/importCsv.ts
export function POST($body: string) {
    const rows = $body.trim().split("\n").slice(1);
    return { imported: rows.length };
}
```

At runtime, `POST($body: string)` accepts any `text/*` `Content-Type` (such as `text/plain` or `text/csv`) and returns `400` for JSON, multipart, or binary bodies.

```typescript
const result = await sdk.postTodosImportCsv({
    $body: "id,text\n1,Buy milk\n",
})(({ imported }) => ({ imported }));
```

## File & Text Downloads

### Binary Download

Return a `Blob`, `File`, `Uint8Array`, or `ArrayBuffer` directly. Cobalt sends the raw bytes without JSON wrapping (using `blob.type || "application/octet-stream"` for `Blob`/`File`) and publishes `application/octet-stream` (`type: "string", format: "binary"`) in OpenAPI:

```typescript
// server/operations/todos/attachment.ts
export function GET(id: string): Blob {
    return new Blob([`attachment:${id}`], {
        type: "application/octet-stream",
    });
}
```

Calling from the generated SDK returns the raw bytes directly with no field-selection callback:

```typescript
const bytes: ArrayBuffer = await sdk.getTodosAttachment({ id: "att-1" });
```

### Text / CSV Download & Custom Headers (`Response`)

Return a standard Web `Response` whenever you want to set a specific MIME type (such as `text/csv`, `text/plain`, or `application/pdf`), custom headers like `Content-Disposition` or `Cache-Control`, or a custom status code.

Cobalt passes `Response` straight through at runtime, and statically infers the OpenAPI media type from the literal `Content-Type` header on 2xx `return new Response(...)` statements (falling back to `application/octet-stream` if dynamic or omitted):

```typescript
// server/operations/todos/export.ts
export function GET(filename = "todos.csv"): Response {
    const csv = "id,text,completed\n1,Buy milk,false\n";
    return new Response(csv, {
        status: 200,
        headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${filename}"`,
        },
    });
}
```

Calling from the generated SDK returns `string` directly with no field-selection callback:

```typescript
const csv: string = await sdk.getTodosExport({ filename: "my-todos.csv" });
```

## Media-Type Summary

| Operation shape | Inferred media type | SDK call / return |
|---|---|---|
| `POST(data: { ... })` / `POST(name: string)` | `application/json` | `sdk.postOp({ data })` / `sdk.postOp({ name })` |
| `POST(id: string, file: File)` | `multipart/form-data` | `sdk.postOp({ id, file })` |
| `POST($body: File)` (or `File`/`Blob`/`Uint8Array`/`ArrayBuffer`) | `application/octet-stream` | `sdk.postOp({ $body: file })` |
| `POST($body: string)` | `text/plain` (accepts `text/*`) | `sdk.postOp({ $body: text })` |
| `GET(): Blob` (or `File`/`Uint8Array`/`ArrayBuffer`) | `application/octet-stream` | `const bytes: ArrayBuffer = await sdk.getOp` |
| `GET(): Response` with `"Content-Type": "text/csv"` | `text/csv` (default `application/octet-stream`) | Passthrough headers/status; `string` for `text/*`, `ArrayBuffer` for binary |
| `DELETE(): void` | `204 No Content` | Empty `204` response |

## What Stays GraphQL-Only

- **GraphQL operations (`Query`, `Mutation`, `Subscription`) stay JSON-only.** Binary and raw HTTP types (`File`, `Blob`, `Uint8Array`, `ArrayBuffer`, `Response`) are rejected on GraphQL operations and never leak into `schema.graphql`.
- **Field selection, nested resolvers (`types/`), and streaming subscriptions (`async function* Subscription`)** remain GraphQL features.
- A single operation file can export both a GraphQL operation (e.g. `Query`) and REST verbs (e.g. `GET`, `POST`) side by side, and both are available on the combined generated SDK.
