export function GET(header?: string): Response {
    if (header === "invalid") {
        return new Response("Invalid header", {
            status: 400,
            headers: { "Content-Type": "text/plain" },
        });
    }
    return new Response(`${header ?? "id,text"}\n1,Buy milk\n`, {
        headers: { "Content-Type": "text/csv; charset=utf-8" },
    });
}

export function POST($body: string): Response {
    const lines = $body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    return new Response(`lines:${lines.length}`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
}
